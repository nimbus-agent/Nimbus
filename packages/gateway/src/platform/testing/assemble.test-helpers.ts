import { afterAll, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processEnvSet } from "../env-access.ts";
import type { PlatformPaths } from "../paths.ts";
import type { PlatformServices } from "../types.ts";
// The baked trust feed is fetched 5 s after boot; several boots below live longer than that, and a
// unit test must not reach the real feed (nor append its ledger row).
export const NO_TRUST_FEED = { trust: { feed: null, snapshot: null } } as const;

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupAssembleTests() {
  // Every in-process `assemblePlatformServices` below builds the REAL notification runtime. It must
  // never probe for (Windows: register an AUMID under HKCU) or raise a real OS toast. The repo-root
  // test preload already forces this, but a `bun test` run from a package directory does not load
  // that preload, so the file sets it itself.
  let originalNotificationsEnv: string | undefined;

  beforeAll(() => {
    originalNotificationsEnv = process.env["NIMBUS_NOTIFICATIONS"];
    processEnvSet("NIMBUS_NOTIFICATIONS", "off");
  });

  afterAll(() => {
    processEnvSet("NIMBUS_NOTIFICATIONS", originalNotificationsEnv);
  });
}

/** The state and hooks each file's "assemblePlatformServices — in-process assembly" block starts with. Call it once, first in the block. */
export function setupInProcessAssembly() {
  let tmpDir: string;

  let originalSkipEmbed: string | undefined;

  let services: PlatformServices | null = null;

  beforeEach(() => {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-assemble-")));
    originalSkipEmbed = process.env["NIMBUS_SKIP_EMBEDDING_RUNTIME"];
    processEnvSet("NIMBUS_SKIP_EMBEDDING_RUNTIME", "1");
  });

  function makePaths(): PlatformPaths {
    const socketBaseName = `nimbus-assemble-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const socketPath =
      process.platform === "win32" ? `\\\\.\\pipe\\${socketBaseName}` : join(tmpDir, "g.sock");
    return {
      runtimeDir: join(tmpDir, "data"),
      baseConfigDir: join(tmpDir, "config"),
      profile: { name: "default", separate: false, source: "default" as const },
      configDir: join(tmpDir, "config"),
      dataDir: join(tmpDir, "data"),
      logDir: join(tmpDir, "logs"),
      socketPath,
      extensionsDir: join(tmpDir, "extensions"),
      tempDir: join(tmpDir, "tmp"),
      sandboxDir: join(tmpDir, "sandbox"),
    };
  }

  return {
    get tmpDir() {
      return tmpDir;
    },
    get originalSkipEmbed() {
      return originalSkipEmbed;
    },
    get services() {
      return services;
    },
    set services(value: typeof services) {
      services = value;
    },
    makePaths,
  };
}
