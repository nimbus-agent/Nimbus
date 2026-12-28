import { describe, expect, test } from "bun:test";
import { BASELINE_KEYS, isExtensionBaselineEnvKey } from "./extension-env.ts";
import {
  extensionEntryRelPath,
  isReservedEnv,
  isStarterPack,
  parseExtensionManifestForRegistry,
  parseExtensionManifestJson,
  rawManifestEntryRelPath,
} from "./manifest.ts";

describe("requires and kind", () => {
  const parseWith = (extra: Record<string, unknown>) =>
    parseExtensionManifestJson(JSON.stringify({ id: "x", version: "1.0.0", ...extra }));
  const pack = (extra: Record<string, unknown>) =>
    parseWith({ kind: "starter-pack", dependsOn: { a: "^1.0.0" }, ...extra });

  test("kind defaults to extension", () => {
    const m = parseWith({});
    expect(m.kind).toBe("extension");
    expect(isStarterPack(m)).toBe(false);
  });

  test("unknown kind refused", () => {
    expect(() => parseWith({ kind: "pack" })).toThrow(/kind must be "extension" or "starter-pack"/);
  });

  test("requires.connectors parsed sorted and deduped", () => {
    const m = parseWith({ requires: { connectors: ["slack", "github", "github"] } });
    expect(m.requires).toEqual({ connectors: ["github", "slack"] });
  });

  test("malformed connector id refused", () => {
    expect(() => parseWith({ requires: { connectors: ["GitHub"] } })).toThrow(
      /requires.connectors\[0\] must match/,
    );
  });

  test("unknown well-formed connector id accepted", () => {
    const m = parseWith({ requires: { connectors: ["not-a-real-connector"] } });
    expect(m.requires).toEqual({ connectors: ["not-a-real-connector"] });
  });

  test("requires with unknown key refused", () => {
    expect(() => parseWith({ requires: { connectors: ["github"], extensions: [] } })).toThrow(
      /unknown key: extensions/,
    );
  });

  test("empty connectors refused", () => {
    expect(() => parseWith({ requires: { connectors: [] } })).toThrow(
      /requires.connectors must be non-empty/,
    );
  });

  test("starter pack with entry refused", () => {
    expect(() => pack({ entry: "dist/index.js" })).toThrow(/a starter pack must not declare entry/);
  });

  test("starter pack with entrypoint refused", () => {
    expect(() => pack({ entrypoint: "dist/server.js" })).toThrow(
      /a starter pack must not declare entry/,
    );
  });

  test("starter pack with permissions refused", () => {
    expect(() => pack({ permissions: { network: ["x.io"] } })).toThrow(
      /a starter pack must not declare permissions/,
    );
    expect(() => pack({ permissions: { filesystem: { read: ["~/x"] } } })).toThrow(
      /a starter pack must not declare permissions/,
    );
    expect(() => pack({ permissions: [] })).toThrow(/a starter pack must not declare permissions/);
  });

  test("starter pack with empty permissions accepted", () => {
    const m = pack({ permissions: { network: [], filesystem: { read: [], write: [] } } });
    expect(isStarterPack(m)).toBe(true);
  });

  test("starter pack with sync refused", () => {
    expect(() =>
      pack({ sync: { contract: "1", intervalSeconds: 60, itemTypes: ["note"] } }),
    ).toThrow(/must not declare sync/);
  });

  test("starter pack with credentials refused", () => {
    expect(() => pack({ credentials: { token: { env: "X_TOKEN" } } })).toThrow(
      /must not declare credentials/,
    );
  });

  test("starter pack with neither dependsOn nor requires refused", () => {
    expect(() => parseWith({ kind: "starter-pack" })).toThrow(
      /a starter pack must declare dependsOn or requires/,
    );
  });

  test("starter pack with only requires accepted", () => {
    const m = parseWith({ kind: "starter-pack", requires: { connectors: ["github"] } });
    expect(m.kind).toBe("starter-pack");
    expect(isStarterPack(m)).toBe(true);
  });

  test("starter pack entry is the manifest", () => {
    expect(extensionEntryRelPath(pack({}))).toBe("nimbus.extension.json");
    expect(rawManifestEntryRelPath({ kind: "starter-pack" })).toBe("nimbus.extension.json");
  });

  test("extension entry rule unchanged", () => {
    expect(extensionEntryRelPath(parseWith({}))).toBe("dist/index.js");
    expect(extensionEntryRelPath(parseWith({ entrypoint: "dist/server.js" }))).toBe(
      "dist/server.js",
    );
    expect(rawManifestEntryRelPath({})).toBe("dist/index.js");
  });
});

describe("parseExtensionManifestJson — sync + credentials", () => {
  const base = { id: "x", version: "1.0.0" };
  const parse = (extra: Record<string, unknown>) =>
    parseExtensionManifestJson(JSON.stringify({ ...base, ...extra }));
  const okSync = { contract: "1", intervalSeconds: 300, itemTypes: ["highlight"] } as const;

  test("parses sync block", () => {
    const m = parse({ sync: okSync, credentials: { token: { env: "READWISE_TOKEN" } } });
    expect(m.sync).toEqual(okSync);
    expect(m.credentials).toEqual({ token: { env: "READWISE_TOKEN" } });
    expect(
      parseExtensionManifestForRegistry(JSON.stringify({ ...base, sync: okSync })).manifest.sync,
    ).toEqual(okSync);
  });

  test("absent blocks stay absent and legacy syncInterval is ignored", () => {
    const m = parse({ syncInterval: 5 });
    expect(m.sync).toBeUndefined();
    expect(m.credentials).toBeUndefined();
  });

  test("refuses sync.contract other than 1", () => {
    expect(() => parse({ sync: { ...okSync, contract: "2" } })).toThrow(/sync\.contract/);
  });

  test("refuses intervalSeconds < 60", () => {
    expect(() => parse({ sync: { ...okSync, intervalSeconds: 59 } })).toThrow(/intervalSeconds/);
    expect(() => parse({ sync: { ...okSync, intervalSeconds: 60.5 } })).toThrow(/intervalSeconds/);
  });

  test("refuses bad itemTypes and unknown sync keys", () => {
    expect(() => parse({ sync: { ...okSync, itemTypes: [] } })).toThrow(/itemTypes/);
    expect(() => parse({ sync: { ...okSync, itemTypes: ["Bad"] } })).toThrow(/itemTypes/);
    expect(() => parse({ sync: { ...okSync, extra: 1 } })).toThrow(/unknown key/);
  });

  test("refuses reserved env var NODE_OPTIONS", () => {
    for (const env of ["NODE_OPTIONS", "NIMBUS_X", "BUN_X", "PATH", "HOME", "TMPDIR", "lower"]) {
      expect(() => parse({ credentials: { token: { env } } })).toThrow(/env/);
    }
  });

  test("refuses dynamic-loader injection variables (LD_*, DYLD_*)", () => {
    for (const env of [
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "LD_AUDIT",
      "DYLD_INSERT_LIBRARIES",
      "DYLD_X",
    ]) {
      expect(() => parse({ credentials: { token: { env } } })).toThrow(/reserved/);
    }
  });

  test("refuses Windows command-resolution variables COMSPEC and PATHEXT", () => {
    for (const env of ["COMSPEC", "PATHEXT"]) {
      expect(() => parse({ credentials: { token: { env } } })).toThrow(/reserved/);
    }
  });

  test("refuses every extensionProcessEnv baseline key (a credential would overwrite it)", () => {
    for (const env of BASELINE_KEYS) {
      expect(() => parse({ credentials: { token: { env } } })).toThrow(/reserved/);
    }
    // Including the ones the older hand-written list missed.
    for (const env of ["APPDATA", "LOCALAPPDATA", "LANG", "TZ", "BUN_INSTALL"]) {
      expect(isExtensionBaselineEnvKey(env)).toBe(true);
    }
  });

  test("a name merely containing a reserved fragment is still accepted", () => {
    for (const env of ["MY_LD_TOKEN", "API_PATH", "XDYLD_KEY", "COMSPEC_TOKEN"]) {
      expect(parse({ credentials: { token: { env } } }).credentials).toEqual({ token: { env } });
    }
  });

  test("refuses duplicate env across credentials", () => {
    expect(() =>
      parse({ credentials: { a: { env: "SAME_VAR" }, b: { env: "SAME_VAR" } } }),
    ).toThrow(/duplicate/);
  });

  test("refuses bad credential names and unknown entry keys", () => {
    expect(() => parse({ credentials: { Bad: { env: "OK_VAR" } } })).toThrow(/credentials/);
    expect(() => parse({ credentials: { a: { env: "OK_VAR", x: 1 } } })).toThrow(/unknown key/);
  });
});

describe("isReservedEnv", () => {
  test("refuses reserved names, baseline keys and reserved prefixes; allows an ordinary name", () => {
    expect(isReservedEnv("PATH")).toBe(true);
    expect(isReservedEnv("COMSPEC")).toBe(true);
    expect(isReservedEnv("LANG")).toBe(true);
    expect(isReservedEnv("NIMBUS_TOKEN")).toBe(true);
    expect(isReservedEnv("LD_PRELOAD")).toBe(true);
    expect(isReservedEnv("API_PATH")).toBe(false);
    expect(isReservedEnv("PETSTORE_KEY")).toBe(false);
  });
});
