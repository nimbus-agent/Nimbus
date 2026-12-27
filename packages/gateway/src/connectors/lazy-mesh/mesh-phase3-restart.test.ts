/**
 * The phase 3 bundle is ONE MCP client for some forty connectors (iac, the flag providers, the cloud
 * cost tools...), built from the Vault when it starts. Every use pushes its idle timeout back, so a
 * connector enabled or re-authenticated while the bundle runs (`nimbus connector auth iac --enable`)
 * stayed invisible until the gateway restarted. `connector.auth` for a bundle service retires it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MCPClient } from "@mastra/mcp";

import type { PlatformPaths } from "../../platform/paths.ts";
import { createMockVault } from "../../vault/mock.ts";
import { LazyDrainTracker } from "./drain.ts";
import { LAZY_MESH } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";

let base: string | undefined;
let mesh: LazyConnectorMesh | undefined;

afterEach(async () => {
  await mesh?.disconnect();
  mesh = undefined;
  if (base !== undefined) rmSync(base, { recursive: true, force: true });
  base = undefined;
});

function makePaths(dir: string): PlatformPaths {
  return {
    runtimeDir: join(dir, "nimbus", "data"),
    baseConfigDir: join(dir, "nimbus", "config"),
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: join(dir, "nimbus", "config"),
    dataDir: join(dir, "nimbus", "data"),
    logDir: join(dir, "nimbus", "log"),
    socketPath: join(dir, "nimbus", "sock"),
    extensionsDir: join(dir, "nimbus", "ext"),
    tempDir: join(dir, "nimbus", "tmp"),
    sandboxDir: join(dir, "nimbus", "sandbox"),
  };
}

type Slots = { lazySlots: Map<string, unknown> };

describe("restartServices for a bundle service", () => {
  test("retires the running slot and bumps its generation so the next use respawns", async () => {
    base = mkdtempSync(join(tmpdir(), "nimbus-phase3-restart-"));
    const m = new LazyConnectorMesh(makePaths(base), createMockVault(), {});
    mesh = m;
    let disconnected = false;
    const internals = m as unknown as Slots;
    internals.lazySlots.set(LAZY_MESH.phase3Bundle, {
      client: {
        listTools: () => Promise.resolve({}),
        disconnect: () => {
          disconnected = true;
          return Promise.resolve();
        },
      } as unknown as MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });
    const epoch = m.getToolsEpoch();
    m.restartServices(["iac"]);
    expect(internals.lazySlots.has(LAZY_MESH.phase3Bundle)).toBe(false);
    expect(m.getToolsEpoch()).toBeGreaterThan(epoch);
    for (let i = 0; i < 10 && !disconnected; i++) await Promise.resolve();
    expect(disconnected).toBe(true);
  });

  test("with no running slot it does nothing", () => {
    base = mkdtempSync(join(tmpdir(), "nimbus-phase3-restart-"));
    const m = new LazyConnectorMesh(makePaths(base), createMockVault(), {});
    mesh = m;
    const epoch = m.getToolsEpoch();
    m.restartServices(["iac"]);
    expect(m.getToolsEpoch()).toBe(epoch);
  });
  test("a spawn still reading the Vault when the bundle is retired installs nothing", async () => {
    base = mkdtempSync(join(tmpdir(), "nimbus-phase3-restart-"));
    const vault = createMockVault();
    await vault.set("gitguardian.api_key", "k");
    let release: () => void = () => undefined;
    const paused = new Promise<void>((r) => {
      release = r;
    });
    let reading: () => void = () => undefined;
    const started = new Promise<void>((r) => {
      reading = r;
    });
    const get = vault.get.bind(vault);
    vault.get = async (key: string) => {
      reading();
      await paused;
      return get(key);
    };
    const m = new LazyConnectorMesh(makePaths(base), vault, {});
    mesh = m;
    const internals = m as unknown as { lazySlots: Map<string, { client?: unknown }> };
    const spawn = m.ensurePhase3BundleRunning();
    await started;
    m.restartServices(["iac"]);
    release();
    await spawn;
    expect(internals.lazySlots.get(LAZY_MESH.phase3Bundle)?.client).toBeUndefined();
    await m.ensurePhase3BundleRunning();
    expect(internals.lazySlots.get(LAZY_MESH.phase3Bundle)?.client).toBeDefined();
  });
});
