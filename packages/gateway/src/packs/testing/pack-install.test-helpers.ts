import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRolePackManifestValue, type RolePackManifest } from "@nimbus-dev/registry-format";
import { CATALOG_AGENT_NAMES } from "../../catalog/agent-catalog.ts";
import { builtinCatalogConnectorIds } from "../../catalog/catalog-list.ts";
import {
  getLayeredConfig,
  initLayeredConfig,
  resetLayeredConfigsForTests,
} from "../../config/layered-config.ts";
import { BUNDLED_PACKS } from "../bundled-packs.ts";
import { type PackDeps, PackError, type PackOwnerGate } from "../pack-install.ts";
import { createPackLayerStore, type PackLayerStore } from "../pack-layer-store.ts";

type GateCall = Parameters<PackOwnerGate>[0];

export function gate(answer = true): { gate: PackOwnerGate; calls: GateCall[] } {
  const calls: GateCall[] = [];
  return {
    calls,
    gate: async (action) => {
      calls.push(action);
      return answer;
    },
  };
}

export function fileText(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 1,
    id: "mine",
    name: "Mine",
    version: "1.0.0",
    description: "A local pack.",
    roles: [],
    suggestedConnectors: [],
    members: [],
    defaults: "[decisions]\nmin_confidence = 0.5\n",
    ...over,
  });
}

export const FILE_PATH = join(tmpdir(), "mine.json");

export async function refusal(p: Promise<unknown>): Promise<PackError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof PackError) return err;
    throw err;
  }
  throw new Error("expected a PackError");
}

export function pmWith(over: Partial<RolePackManifest>): RolePackManifest {
  const pm = BUNDLED_PACKS.get("pm");
  if (pm === undefined) throw new Error("pm missing");
  return parseRolePackManifestValue({ ...pm, ...over });
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupPackInstallTests() {
  let dir: string;

  let store: PackLayerStore;

  beforeEach(() => {
    resetLayeredConfigsForTests();
    dir = mkdtempSync(join(tmpdir(), "nimbus-pack-install-"));
    store = createPackLayerStore({ configDir: dir });
    initLayeredConfig(dir, { packs: store });
  });

  afterEach(() => {
    resetLayeredConfigsForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  function deps(over: Partial<PackDeps> = {}): PackDeps {
    return {
      store,
      configDir: dir,
      bundled: BUNDLED_PACKS,
      isProduction: () => false,
      isConfigured: async (id) => id === "slack",
      connectorIds: new Set(builtinCatalogConnectorIds()),
      agentNames: new Set(CATALOG_AGENT_NAMES),
      now: () => new Date("2026-10-24T00:00:00.000Z"),
      ...over,
    };
  }

  const profile = (): string => getLayeredConfig(dir).profile.name;

  const packDir = (): string => join(dir, "packs", profile());

  const layerFile = (id: string): string => join(packDir(), `${id}.toml`);

  const recordFile = (id: string): string => join(packDir(), `${id}.pack.json`);

  const activeFile = (): string => join(packDir(), "active.json");

  return {
    get dir() {
      return dir;
    },
    get store() {
      return store;
    },
    set store(value: typeof store) {
      store = value;
    },
    deps,
    profile,
    packDir,
    layerFile,
    recordFile,
    activeFile,
  };
}
