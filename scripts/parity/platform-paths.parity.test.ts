// The CLI and the gateway each resolve the platform paths, because neither may import the other.
// If they drift, the CLI looks for gateway.json, the proof key or the profile marker where the
// gateway never put them.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCliBasePaths, requireProfilePaths } from "../../packages/cli/src/paths.ts";
import { processEnvGet, processEnvSet } from "../../packages/gateway/src/platform/env-access.ts";
import {
  createPlatformFoldersForCurrentOs,
  openPlatformProfile,
} from "../../packages/gateway/src/platform/paths.ts";

const KEYS = [
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "NIMBUS_CONFIG_DIR",
  "NIMBUS_GATEWAY_SOCKET",
  "NIMBUS_PROFILE",
  "NIMBUS_DEMO",
] as const;

let tmp: string;
let saved: Map<string, string | undefined>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "nimbus-paths-parity-"));
  saved = new Map(KEYS.map((k) => [k, processEnvGet(k)]));
  for (const k of KEYS) processEnvSet(k, undefined);
  for (const k of ["APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const) {
    processEnvSet(k, join(tmp, k.toLowerCase()));
  }
});

afterEach(() => {
  for (const [k, v] of saved) processEnvSet(k, v);
  rmSync(tmp, { recursive: true, force: true });
});

/** Folders only: neither side reads the marker here. */
function expectSameFolders(): void {
  const gateway = createPlatformFoldersForCurrentOs();
  const { runtimeDir, baseConfigDir, socketPath, demo } = gateway;
  expect(getCliBasePaths()).toEqual({
    runtimeDir,
    baseConfigDir,
    socketPath,
    ...(demo === true ? { demo } : {}),
  });
}

describe("platform paths parity: CLI ≡ gateway", () => {
  test("the folders that do not move with a profile, by default and in the demo root", () => {
    expectSameFolders();
    processEnvSet("NIMBUS_DEMO", "1");
    expectSameFolders();
  });

  test("an overridden socket and config folder", () => {
    processEnvSet("NIMBUS_GATEWAY_SOCKET", join(tmp, "s.sock"));
    processEnvSet("NIMBUS_CONFIG_DIR", join(tmp, "override"));
    expectSameFolders();
  });

  const CASES: ReadonlyArray<{ name: string; marker?: string; env?: string }> = [
    { name: "no marker, no variable" },
    { name: "a marker", marker: "work\n" },
    { name: "the variable over a marker", marker: "work", env: "home" },
    { name: "the variable set to default", marker: "work", env: "default" },
  ];

  for (const c of CASES) {
    test(`every path and the profile agree with ${c.name}`, () => {
      processEnvSet("NIMBUS_CONFIG_DIR", tmp);
      if (c.marker !== undefined) writeFileSync(join(tmp, ".nimbus-profile"), c.marker);
      processEnvSet("NIMBUS_PROFILE", c.env);
      const gateway = openPlatformProfile(createPlatformFoldersForCurrentOs());
      expect<unknown>(requireProfilePaths()).toEqual(gateway);
      expect(gateway.runtimeDir).toBe(gateway.dataDir);
      expect(gateway.baseConfigDir).toBe(gateway.configDir);
    });
  }

  test("a refused name: both refuse it, each in its own words", () => {
    processEnvSet("NIMBUS_CONFIG_DIR", tmp);
    processEnvSet("NIMBUS_PROFILE", "../evil");
    expect(requireProfilePaths().profile.problem).toContain("../evil");

    expect(() => openPlatformProfile(createPlatformFoldersForCurrentOs())).toThrow("../evil");
  });
});
