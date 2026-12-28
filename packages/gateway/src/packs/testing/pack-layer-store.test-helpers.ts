import { afterEach, beforeEach, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initLayeredConfig, resetLayeredConfigsForTests } from "../../config/layered-config.ts";
import {
  createPackLayerStore,
  PackLayerRefusedError,
  type PackLayerStore,
} from "../pack-layer-store.ts";

export const CONF = (v: string) => `[decisions]\nmin_confidence = ${v}\n`;

export function refusal(fn: () => unknown): PackLayerRefusedError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(PackLayerRefusedError);
    return err as PackLayerRefusedError;
  }
  throw new Error("expected a PackLayerRefusedError");
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupPackLayerStoreTests() {
  let dir: string;

  beforeEach(() => {
    resetLayeredConfigsForTests();
    dir = mkdtempSync(join(tmpdir(), "nimbus-pack-store-"));
  });

  afterEach(() => {
    resetLayeredConfigsForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  const profileDir = (profile = "default") => join(dir, "packs", profile);

  const packFile = (id: string, profile = "default") => join(profileDir(profile), `${id}.toml`);

  const activeFile = (profile = "default") => join(profileDir(profile), "active.json");

  const writeActive = (body: string, profile = "default") => {
    mkdirSync(profileDir(profile), { recursive: true });
    writeFileSync(activeFile(profile), body);
  };

  /** A store wired into a fresh reader for `dir` (default profile unless given). */
  function wired(explicitProfile?: string): PackLayerStore {
    const store = createPackLayerStore({ configDir: dir });
    initLayeredConfig(dir, {
      packs: store,
      ...(explicitProfile !== undefined ? { explicitProfile } : {}),
    });
    return store;
  }

  return {
    get dir() {
      return dir;
    },
    profileDir,
    packFile,
    activeFile,
    writeActive,
    wired,
  };
}
