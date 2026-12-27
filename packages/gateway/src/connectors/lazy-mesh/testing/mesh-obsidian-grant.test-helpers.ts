import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MCPClient } from "@mastra/mcp";
import type { PlatformPaths } from "../../../platform/paths.ts";
import type { AppContainerGrantRevoker } from "../../../platform/sandbox/win32-grant-revoke.ts";
import { LAZY_MESH } from "../keys.ts";
import type { LazyConnectorMesh } from "../mesh.ts";
import type { ObsidianGrantLedgerStore } from "../obsidian-grant-ledger.ts";
import type { LazyMcpSlot, MeshLogger } from "../slot.ts";

/** The fixed clock every mesh here runs on, and the daily note it names in a default vault. */
export const NOW = new Date(Date.UTC(2026, 10, 5, 12));
export const note = (vault: string): string => join(vault, "2026-11-05.md");

export function makePaths(base: string): PlatformPaths {
  return {
    runtimeDir: join(base, "nimbus", "data"),
    baseConfigDir: join(base, "nimbus", "config"),
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: join(base, "nimbus", "config"),
    dataDir: join(base, "nimbus", "data"),
    logDir: join(base, "nimbus", "log"),
    socketPath: join(base, "nimbus", "sock"),
    extensionsDir: join(base, "nimbus", "ext"),
    tempDir: join(base, "nimbus", "tmp"),
    sandboxDir: join(base, "nimbus", "sandbox"),
  };
}

export type Revokes = string[][];

export function fakeRevoker(
  active: boolean,
  revokes: Revokes,
  outcome: () => Promise<void> = () => Promise.resolve(),
): AppContainerGrantRevoker {
  return {
    active,
    revoke: (paths) => {
      revokes.push([...paths]);
      return outcome();
    },
  };
}

/** An in-memory ledger that counts its saves. */
export function memoryLedger(
  initial: readonly string[],
): ObsidianGrantLedgerStore & { saves: number } {
  let paths = [...initial];
  const store = {
    saves: 0,
    load: () => [...paths],
    save: (next: readonly string[]) => {
      store.saves += 1;
      paths = [...next];
    },
  };
  return store;
}

export function warnings(): { logger: MeshLogger; msgs: string[] } {
  const msgs: string[] = [];
  return { msgs, logger: { warn: (_b, msg) => msgs.push(msg ?? "") } };
}

export function internals(m: LazyConnectorMesh): {
  lazySlots: Map<string, LazyMcpSlot>;
  filesystem: unknown;
} {
  return m as unknown as { lazySlots: Map<string, LazyMcpSlot>; filesystem: unknown };
}

export function obsidianClient(m: LazyConnectorMesh): MCPClient | undefined {
  return internals(m).lazySlots.get(LAZY_MESH.obsidian)?.client;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupMeshObsidianGrantTests() {
  const temps: string[] = [];

  let mesh: LazyConnectorMesh | undefined;

  function tempBase(): string {
    const d = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-mesh-obs-")));
    temps.push(d);
    return d;
  }

  afterEach(async () => {
    if (mesh !== undefined) await mesh.disconnect();
    mesh = undefined;
    for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A tree with one root holding one vault, plus a plain folder. */
  function tree(): { base: string; root: string; vault: string } {
    const base = tempBase();
    const root = join(base, "notes");
    const vault = join(root, "vaultA");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(root, "plain"));
    return { base, root, vault };
  }

  return {
    get mesh() {
      return mesh;
    },
    set mesh(value: typeof mesh) {
      mesh = value;
    },
    tempBase,
    tree,
  };
}
