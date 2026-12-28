import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { testProfileFolders } from "../testing/platform-folders.ts";
import { resolveBootPaths } from "./boot-paths.ts";
import { PlatformInitError } from "./errors.ts";
import type { PlatformFolders } from "./paths.ts";

class Exited extends Error {}

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "nimbus-boot-paths-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const folders = (): PlatformFolders => ({
  ...testProfileFolders(join(tmp, "config"), join(tmp, "data")),
  logDir: join(tmp, "data", "logs"),
  socketPath: join(tmp, "gw.sock"),
  extensionsDir: join(tmp, "ext"),
  tempDir: join(tmp, "temp"),
  sandboxDir: join(tmp, "sandbox"),
});

/** `resolveBootPaths` over `source`, returning what its failure was handed. */
function failureOf(source: () => PlatformFolders): { err: unknown; logDir: string | undefined } {
  let seen: { err: unknown; logDir: string | undefined } | undefined;
  expect(() =>
    resolveBootPaths((err, logDir) => {
      seen = { err, logDir };
      throw new Exited();
    }, source),
  ).toThrow(Exited);
  if (seen === undefined) throw new Error("fatal was not called");
  return seen;
}

describe("resolveBootPaths", () => {
  test("returns the folders with the profile they open", () => {
    const paths = resolveBootPaths(() => {
      throw new Exited();
    }, folders);
    expect(paths.runtimeDir).toBe(join(tmp, "data"));
    expect(paths.profile.separate).toBe(false);
  });

  test("without a source it asks the running OS, and NIMBUS_CONFIG_DIR still moves the config", () => {
    const saved = process.env["NIMBUS_CONFIG_DIR"];
    process.env["NIMBUS_CONFIG_DIR"] = join(tmp, "config");
    try {
      const paths = resolveBootPaths((err) => {
        throw err;
      });
      expect(paths.baseConfigDir).toBe(join(tmp, "config"));
      expect(paths.runtimeDir).toBe(paths.dataDir);
    } finally {
      if (saved === undefined) delete process.env["NIMBUS_CONFIG_DIR"];
      else process.env["NIMBUS_CONFIG_DIR"] = saved;
    }
  });

  test("a profile that cannot be opened is logged under runtimeDir", () => {
    const broken = (): PlatformFolders => ({ ...folders(), baseConfigDir: tmp });
    writeFileSync(join(tmp, ".nimbus-profile"), "bad name");
    const saved = process.env["NIMBUS_PROFILE"];
    delete process.env["NIMBUS_PROFILE"];
    try {
      const { err, logDir } = failureOf(broken);
      expect((err as Error).message).toBe(
        'Invalid profile name "bad name" from .nimbus-profile. Run: nimbus profile switch default',
      );
      // What the gateway prints when it stops: one line, no code.
      expect(Bun.inspect(err)).toBe((err as Error).message);
      expect(logDir).toBe(join(tmp, "data", "logs"));
    } finally {
      if (saved !== undefined) process.env["NIMBUS_PROFILE"] = saved;
    }
  });

  test("with no folders at all there is nowhere to log", () => {
    const { err, logDir } = failureOf(() => {
      throw new PlatformInitError("APPDATA is not set.");
    });
    expect(err).toBeInstanceOf(PlatformInitError);
    expect(logDir).toBeUndefined();
  });
});
