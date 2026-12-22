import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { listExtensions } from "../../automation/extension-store.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import {
  finishMigration,
  getMigration,
  listMigrations,
  recordMigrationPrepared,
} from "./migration-store.ts";
import {
  consentThat,
  EXT,
  HOST,
  LEGACY,
  LEGACY_KEY,
  MANIFEST_EXTRA,
  NOW,
  setupMigrationEngineTests,
  throwNonError,
} from "./testing/migration-engine.test-helpers.ts";

const scene = setupMigrationEngineTests();
const { buildRegistry, deps, engine, onlyRow, stageRootOf } = scene;

test("a row left by an older release whose stage path lies outside its own directory is never trusted", async () => {
  await engine().evaluate();
  const row = onlyRow();
  scene.db.run("DELETE FROM connector_migration");
  recordMigrationPrepared(
    scene.db,
    {
      id: row.id,
      legacyServiceId: LEGACY,
      extensionId: EXT,
      version: "1.0.0",
      treeDigest: row.treeDigest ?? "",
      stagePath: scene.tmp,
    },
    NOW,
  );
  await expect(engine().accept(row.id, consentThat(true, []))).rejects.toThrow(
    /ERR_EXTENSION_MIGRATION_FAILED/,
  );
  expect(existsSync(scene.tmp)).toBe(true);
  expect(listExtensions(scene.db)).toEqual([]);
});

describe("branch coverage: verification against the continuity table", () => {
  test("host and item-type lists are compared as sets, whatever their order", async () => {
    await buildRegistry({
      ...MANIFEST_EXTRA,
      permissions: { network: ["b.example", "a.example", HOST] },
      sync: { ...MANIFEST_EXTRA.sync, itemTypes: ["highlight", "book", "article"] },
    });
    const table = [
      {
        ...scene.entry,
        expectedPermissions: { network: [HOST, "B.example", "a.example"], read: [], write: [] },
        itemTypes: ["article", "highlight", "book"],
      },
    ];
    await engine({ continuityTable: table }).evaluate();
    expect(onlyRow().state).toBe("awaiting_approval");
  });

  test("a different source root fingerprint is named", async () => {
    const table = [{ ...scene.entry, sourceRootFingerprint: "0".repeat(16) }];
    await engine({ continuityTable: table }).evaluate();
    expect(onlyRow().error).toContain("sourceRootFingerprint differs");
  });

  test("a different publisher key is named", async () => {
    const table = [{ ...scene.entry, publisherKey: Buffer.alloc(32, 7).toString("base64") }];
    await engine({ continuityTable: table }).evaluate();
    expect(onlyRow().error).toContain("publisherKey differs");
  });

  test("an extra filesystem read grant is named", async () => {
    const outside = join(scene.tmp, "outside");
    mkdirSync(outside);
    await buildRegistry({
      ...MANIFEST_EXTRA,
      permissions: { network: [HOST], filesystem: { read: [outside], write: [] } },
    });
    await engine().evaluate();
    expect(onlyRow().error).toContain("permissions.read differs");
  });

  test("an extra filesystem write grant is named", async () => {
    const outside = join(scene.tmp, "outside");
    mkdirSync(outside);
    await buildRegistry({
      ...MANIFEST_EXTRA,
      permissions: { network: [HOST], filesystem: { read: [], write: [outside] } },
    });
    await engine().evaluate();
    expect(onlyRow().error).toContain("permissions.write differs");
  });

  test("a grant that cannot be resolved is a permissions difference", async () => {
    await buildRegistry({
      ...MANIFEST_EXTRA,
      permissions: {
        network: [HOST],
        filesystem: { read: [join(scene.tmp, "missing")], write: [] },
      },
    });
    await engine().evaluate();
    expect(onlyRow().error).toContain("permissions differs");
  });

  test("a manifest that declares no credentials differs from an entry that maps one", async () => {
    const { credentials: _c, ...noCredentials } = MANIFEST_EXTRA;
    await buildRegistry(noCredentials);
    await engine().evaluate();
    expect(onlyRow().error).toContain("credentials differs");
  });

  test("an entry that maps no credential is never migrated, and nothing is fetched", async () => {
    await engine({ continuityTable: [{ ...scene.entry, credentials: {} }] }).evaluate();
    expect(listMigrations(scene.db)).toEqual([]);
    expect(scene.fetches).toEqual([]);
  });
});

describe("branch coverage: prepare and the staged tree", () => {
  test("an id that is not a safe path segment fails the row rather than escaping the data dir", async () => {
    await engine({ newId: () => "../escape" }).evaluate();
    const row = onlyRow();
    expect(row.state).toBe("failed");
    expect(row.error).toContain("not a safe path segment");
    expect(JSON.stringify(scene.logs)).toContain("could not be removed");
    expect(scene.fetches).toEqual([]);
  });

  test("a stored row with an unsafe id has no usable stage and is failed on re-preparing", async () => {
    recordMigrationPrepared(
      scene.db,
      {
        id: "bad id",
        legacyServiceId: LEGACY,
        extensionId: EXT,
        version: "1.0.0",
        treeDigest: "d".repeat(64),
        stagePath: join(scene.tmp, "elsewhere"),
      },
      NOW,
    );
    await engine().evaluate();
    expect(onlyRow().state).toBe("failed");
  });

  test("a row whose stage path was cleared is prepared again under the same id", async () => {
    await engine().evaluate();
    const first = onlyRow();
    scene.db.run("UPDATE connector_migration SET stage_path = NULL WHERE id = ?", [first.id]);
    await engine().evaluate();
    const row = onlyRow();
    expect(row.id).toBe(first.id);
    expect(row.state).toBe("awaiting_approval");
    expect(existsSync(row.stagePath ?? "")).toBe(true);
  });

  test("a stage path outside the migration's own directory is a tampered stage", async () => {
    await engine().evaluate();
    const first = onlyRow();
    scene.db.run("UPDATE connector_migration SET stage_path = ? WHERE id = ?", [
      scene.tmp,
      first.id,
    ]);
    await engine().evaluate();
    expect(onlyRow().state).toBe("failed");
    expect(onlyRow().error).toContain("digest");
  });

  test("a fetch that rejects with a plain value is recorded as text", async () => {
    const base = deps().fetch;
    await engine({ fetch: { ...base, fetchFn: async () => throwNonError() } }).evaluate();
    const row = onlyRow();
    expect(row.state).toBe("failed");
    expect(row.error).not.toBeNull();
  });

  test("a row declined while its fetch was failing is neither rewritten nor paused over", async () => {
    await engine().evaluate();
    const row = onlyRow();
    rmSync(stageRootOf(row.id), { recursive: true, force: true });
    const reason = getConnectorHealth(scene.db, LEGACY).lastError;
    const base = deps().fetch;
    let declinedOnce = false;
    await engine({
      fetch: {
        ...base,
        fetchFn: async () => {
          if (!declinedOnce) {
            declinedOnce = true;
            finishMigration(scene.db, row.id, "declined", null, NOW);
          }
          throw new Error("getaddrinfo ENOTFOUND registry.nimbus.test");
        },
      },
    }).evaluate();
    expect(declinedOnce).toBe(true);
    expect(getMigration(scene.db, row.id)?.state).toBe("declined");
    expect(getMigration(scene.db, row.id)?.error).toBeNull();
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(reason);
  });

  test("a row declined while its package was fetched leaves no stage and no new pause", async () => {
    await engine().evaluate();
    const row = onlyRow();
    rmSync(stageRootOf(row.id), { recursive: true, force: true });
    const reason = getConnectorHealth(scene.db, LEGACY).lastError;
    const base = deps().fetch;
    let declinedOnce = false;
    await engine({
      fetch: {
        ...base,
        fetchFn: async (url, init) => {
          if (!declinedOnce) {
            declinedOnce = true;
            finishMigration(scene.db, row.id, "declined", null, NOW);
          }
          return base.fetchFn(url, init);
        },
      },
    }).evaluate();
    expect(declinedOnce).toBe(true);
    expect(getMigration(scene.db, row.id)?.state).toBe("declined");
    expect(existsSync(stageRootOf(row.id))).toBe(false);
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(reason);
  });
});

describe("Task 7.4 (C12): the extension runtime is off", () => {
  const RUNTIME_OFF =
    "Fixture Reader moved to an extension, and the extension runtime is off (`[extensions] runtime = false`) — turn it on, then run `nimbus connector migrate retry`";

  test("runtime off -> no fetch, no row, paused reason names [extensions] runtime; then runtime on + retry proceeds", async () => {
    await engine({ runtimeEnabled: false }).evaluate();
    expect(scene.fetches).toEqual([]);
    expect(listMigrations(scene.db)).toEqual([]);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    const health = getConnectorHealth(scene.db, LEGACY);
    expect(health.state).toBe("paused");
    expect(health.lastError).toBe(RUNTIME_OFF);

    await engine({ runtimeEnabled: false }).retry();
    expect(scene.fetches).toEqual([]);
    expect(listMigrations(scene.db)).toEqual([]);

    await engine().retry();
    expect(onlyRow().state).toBe("awaiting_approval");
    expect(scene.fetches.length).toBeGreaterThan(0);
  });

  test("runtime off with no legacy credential pauses nothing", async () => {
    await scene.vault.delete(LEGACY_KEY);
    await engine({ runtimeEnabled: false }).evaluate();
    expect(loadSchedulerState(scene.db, LEGACY)).toBeNull();
  });

  test("runtime off leaves a declined row's reason alone at boot", async () => {
    const e = engine();
    await e.evaluate();
    e.decline(onlyRow().id);
    const before = getConnectorHealth(scene.db, LEGACY).lastError;
    await engine({ runtimeEnabled: false }).evaluate();
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(before);
    expect(onlyRow().state).toBe("declined");
  });
});
