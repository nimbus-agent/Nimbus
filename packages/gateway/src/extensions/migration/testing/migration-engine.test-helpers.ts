import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { listExtensions } from "../../../automation/extension-store.ts";
import { transitionHealth } from "../../../connectors/health.ts";
import { upsertIndexedItem } from "../../../index/item-store.ts";
import { setPaused } from "../../../sync/scheduler-store.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../../../testing/bun-test-support.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import type { ContinuityEntry } from "../../continuity/continuity-table.ts";
import type { ReachRunner } from "../../extension-reach.ts";
import type { ExtensionRunGrantEnv } from "../../extension-run-grants.ts";
import { buildTestRegistry } from "../../registry/__fixtures__/build-test-registry.ts";
import type { BuiltinRegistryConfig } from "../../registry/builtin-registry.ts";
import { getRunGrant } from "../../run-grant-store.ts";
import type { MigrationConsentPayload } from "../migration-engine.ts";
import {
  createMigrationEngine,
  type MigrationEngine,
  type MigrationEngineDeps,
  pauseLegacyService,
} from "../migration-engine.ts";
import { listMigrations, recordMigrationPrepared } from "../migration-store.ts";

/** A runner with a live posture: healthy per-host on Linux unless told otherwise. */
export function reachRunner(
  confine: () => string | null,
  opts: {
    platform?: "linux" | "darwin" | "win32";
    fullyActive?: boolean;
    reason?: string | null;
  } = {},
): ReachRunner {
  const platform = opts.platform ?? "linux";
  const scopes = { win32: "all_or_nothing", darwin: "per_port" } as const;
  const scope = platform === "linux" ? undefined : scopes[platform];
  return {
    platform,
    isFullyActive: () => opts.fullyActive ?? true,
    degradedReason: () => opts.reason ?? null,
    ...(scope === undefined ? {} : { networkScope: () => scope }),
    canConfine: confine,
  };
}

export const EXT = "com.example.reader";
export const LEGACY = "fixture_reader";
export const LEGACY_KEY = "fixture_reader.token";
export const TOKEN = "SECRET-TOKEN-VALUE-0123456789";
export const HOST = "reader.example";
export const BUILTIN_URL = "https://registry.nimbus.test/";
/** PR 4 R7: the bytes a bundled-style Readwise scheduler row stores (ruling B4). */
export const SEEDED_CURSOR = "nimbus-readwise1:eyJwYXNzIjoxfQ";
export const NOW = Date.parse("2026-10-20T12:00:00Z");

export const MANIFEST_EXTRA = {
  name: "Fixture Reader",
  permissions: { network: [HOST] },
  credentials: { token: { env: "FIXTURE_TOKEN" } },
  sync: { contract: "1", intervalSeconds: 600, itemTypes: ["highlight", "book"] },
};
export const CODE_ID = "ext_com_example_reader";

export function consentThat(answer: boolean, seen: MigrationConsentPayload[]) {
  return async (p: MigrationConsentPayload): Promise<boolean> => {
    seen.push(p);
    return answer;
  };
}

/** Runs `fn` and returns what it threw, or undefined. */
export async function thrownBy(fn: () => Promise<unknown>): Promise<Error | undefined> {
  try {
    await fn();
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
  return undefined;
}

/** Throws a value that is not an `Error`, as a misbehaving dependency might. */
export function throwNonError(): never {
  const thrown: unknown = "not-an-error-object";
  throw thrown;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupMigrationEngineTests() {
  let tmp: string;

  let registryDir: string;

  let builtin: BuiltinRegistryConfig;

  let entry: ContinuityEntry;

  let db: Database;

  let vault: NimbusVault;

  let offline: boolean;

  let fetches: string[];

  let resumed: string[];

  /** The fake scheduler's pauses: [service id, reason]. */
  let pausedCalls: Array<[string, string | undefined]>;

  /** What the fake registered syncable's `preflight` answers (the forced-canConfine seam). */
  let preflightAnswer: () => string | null;

  let refreshed: string[];

  let logs: unknown[];

  /** The fake scheduler's registrations: service id -> extension id. */
  let registered: Map<string, string>;

  /** Where the fake registrar registers a live, granted extension's sync. */
  let registerMode: "legacy" | "none" | "ext";

  const extraCleanups: Array<() => Promise<void> | void> = [];

  // The folder is wiped on every rebuild, so the sequence is carried here: a rebuild re-publishes the
  // registry, and re-publishing at an accepted sequence with different content is refused (V76).
  let registrySequence = 0;

  async function buildRegistry(extra: Record<string, unknown> = MANIFEST_EXTRA): Promise<void> {
    rmSync(registryDir, { recursive: true, force: true });
    registrySequence += 1;
    const built = await buildTestRegistry(registryDir, {
      id: EXT,
      versions: [{ version: "1.0.0" }],
      publisherId: "nimbus",
      manifestExtra: extra,
      sequence: registrySequence,
    });
    builtin = { url: BUILTIN_URL, rootKey: built.rootKey };
    entry = {
      legacyServiceId: LEGACY,
      extensionId: EXT,
      publisherKey: built.publisherKey,
      sourceRootFingerprint: publisherKeyFingerprint(built.rootKey),
      credentials: { token: LEGACY_KEY },
      expectedPermissions: { network: [HOST], read: [], write: [] },
      itemTypes: ["highlight", "book"],
      displayName: "Fixture Reader",
    };
  }

  beforeEach(async () => {
    tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-migration-")));
    registryDir = join(tmp, "official");
    await buildRegistry();
    db = openMemoryIndexDatabase();
    vault = createMemoryVault();
    await vault.set(LEGACY_KEY, TOKEN);
    offline = false;
    fetches = [];
    resumed = [];
    pausedCalls = [];
    preflightAnswer = () => null;
    refreshed = [];
    logs = [];
    registered = new Map();
    registerMode = "legacy";
  });

  afterEach(async () => {
    for (const c of extraCleanups.splice(0).reverse()) await c();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function grantEnv(platform: NodeJS.Platform = process.platform): ExtensionRunGrantEnv {
    return {
      platform,
      protectedRoots: [join(tmp, "data"), join(tmp, "config")],
      runtimeReadPaths: [join(tmp, "bun-bin")],
      realpath: (p) => realpathSync.native(p),
    };
  }

  /** The fake scheduler's registered syncable: only its `preflight` is read by the engine. */
  function fakeSyncableFor(id: string): { preflight: () => string | null } | undefined {
    return registered.has(id) ? { preflight: () => preflightAnswer() } : undefined;
  }

  function fakePause(id: string, reason?: string): void {
    pausedCalls.push([id, reason]);
    setPaused(db, id, true);
    transitionHealth(db, id, { type: "paused", ...(reason === undefined ? {} : { reason }) });
  }

  function deps(over: Partial<MigrationEngineDeps> = {}): MigrationEngineDeps {
    return {
      db,
      vault,
      dataDir: join(tmp, "data"),
      extensionsDir: join(tmp, "data", "extensions"),
      fetch: {
        fetchFn: async (url) => {
          fetches.push(url);
          if (offline) throw new Error("getaddrinfo ENOTFOUND registry.nimbus.test");
          const u = new URL(url);
          try {
            return new Response(
              readFileSync(join(registryDir, ...u.pathname.split("/").filter(Boolean))),
            );
          } catch {
            return new Response("missing", { status: 404 });
          }
        },
        enforceAirGap: () => false,
        now: () => NOW,
        production: false,
      },
      builtin,
      continuityTable: [entry],
      isBundledConnector: () => false,
      env: grantEnv(),
      runtimeEnabled: true,
      sandbox: reachRunner(() => null),
      extensionSync: {
        // Mirrors the real registrar's contract: (re)register a live, granted extension, else
        // unregister whatever it registered.
        refresh: (id) => {
          refreshed.push(id);
          for (const [k, v] of registered) if (v === id) registered.delete(k);
          const live = listExtensions(db).some((r) => r.id === id) && getRunGrant(db, id) !== null;
          if (!live || registerMode === "none") return;
          registered.set(registerMode === "legacy" ? LEGACY : CODE_ID, id);
        },
      },
      scheduler: {
        resume: (id) => {
          resumed.push(id);
          setPaused(db, id, false);
          transitionHealth(db, id, { type: "resumed" });
        },
        pause: fakePause,
        syncableFor: fakeSyncableFor,
      },
      now: () => NOW,
      logger: { info: (...a: unknown[]) => logs.push(a), warn: (...a: unknown[]) => logs.push(a) },
      ...over,
    };
  }

  function engine(over: Partial<MigrationEngineDeps> = {}): MigrationEngine {
    return createMigrationEngine(deps(over));
  }

  function onlyRow() {
    const rows = listMigrations(db);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) throw new Error("premise: one migration row");
    return row;
  }

  function stageRootOf(id: string): string {
    return join(tmp, "data", "migrations", id);
  }

  return {
    get tmp() {
      return tmp;
    },
    get entry() {
      return entry;
    },
    get db() {
      return db;
    },
    get vault() {
      return vault;
    },
    get offline() {
      return offline;
    },
    set offline(value: typeof offline) {
      offline = value;
    },
    get fetches() {
      return fetches;
    },
    set fetches(value: typeof fetches) {
      fetches = value;
    },
    get resumed() {
      return resumed;
    },
    set resumed(value: typeof resumed) {
      resumed = value;
    },
    get pausedCalls() {
      return pausedCalls;
    },
    get preflightAnswer() {
      return preflightAnswer;
    },
    set preflightAnswer(value: typeof preflightAnswer) {
      preflightAnswer = value;
    },
    get refreshed() {
      return refreshed;
    },
    set refreshed(value: typeof refreshed) {
      refreshed = value;
    },
    get logs() {
      return logs;
    },
    get registered() {
      return registered;
    },
    get registerMode() {
      return registerMode;
    },
    set registerMode(value: typeof registerMode) {
      registerMode = value;
    },
    extraCleanups,
    buildRegistry,
    grantEnv,
    fakeSyncableFor,
    fakePause,
    deps,
    engine,
    onlyRow,
    stageRootOf,
  };
}

/** The state each file's "Task 7.4: an extension that is already installed (replaces ruling B9)" block starts with. Call it once, first in the block. */
export function setupInstalledExtension(scene: ReturnType<typeof setupMigrationEngineTests>) {
  const { engine, onlyRow, stageRootOf } = scene;

  /**
   * The extension installed and approved with the legacy credential — what the owner has after
   * `extension install` + `extension approve` of the official package. Reached through a real
   * accept; the migration row it leaves is then removed, as if it had never existed.
   */
  async function installedAndApproved(): Promise<void> {
    const e = engine();
    await e.evaluate();
    await e.accept(onlyRow().id, consentThat(true, []));
    scene.db.run("DELETE FROM connector_migration");
    pauseLegacyService(scene.db, LEGACY, "seed", NOW);
    scene.fetches = [];
    scene.resumed = [];
    scene.refreshed = [];
  }

  /** An awaiting row for the installed extension, as a prepare before the install left it. */
  function awaitingRow(): string {
    recordMigrationPrepared(
      scene.db,
      {
        id: "pending-1",
        legacyServiceId: LEGACY,
        extensionId: EXT,
        version: "1.0.0",
        treeDigest: listExtensions(scene.db).find((r) => r.id === EXT)?.tree_digest ?? "",
        stagePath: join(stageRootOf("pending-1"), "pkg"),
      },
      NOW,
    );
    return "pending-1";
  }

  return { installedAndApproved, awaitingRow };
}

/** The state each file's "Task 7.4: an extension that is already installed (replaces ruling B9)" block starts with. Call it once, first in the block. */
export function setupInstalledExtensionSeedLegacyItems(
  scene: ReturnType<typeof setupMigrationEngineTests>,
) {
  /** The owner's existing items under the legacy id, which no branch here may touch. */
  function seedLegacyItems(): void {
    for (const externalId of ["201", "202"]) {
      upsertIndexedItem(scene.db, {
        service: LEGACY,
        type: "highlight",
        externalId,
        title: `kept ${externalId}`,
        modifiedAt: 1,
        syncedAt: 1,
      });
    }
  }

  function legacyItemCount(): number {
    const r = scene.db.query("SELECT COUNT(*) AS n FROM item WHERE service = ?").get(LEGACY) as {
      n: number;
    };
    return r.n;
  }

  return { seedLegacyItems, legacyItemCount };
}
