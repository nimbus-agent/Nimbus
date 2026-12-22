import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listExtensions } from "../../automation/extension-store.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import {
  awaitingApprovalReason,
  createMigrationEngine,
  type MigrationConsentPayload,
  type MigrationEngine,
  pauseLegacyService,
} from "./migration-engine.ts";
import { listMigrations } from "./migration-store.ts";
import {
  consentThat,
  EXT,
  HOST,
  LEGACY,
  LEGACY_KEY,
  MANIFEST_EXTRA,
  NOW,
  SEEDED_CURSOR,
  setupMigrationEngineTests,
} from "./testing/migration-engine.test-helpers.ts";

const scene = setupMigrationEngineTests();
const { buildRegistry, deps, engine, onlyRow, stageRootOf } = scene;

describe("evaluate", () => {
  test("no readwise.token -> no row, no fetch", async () => {
    await scene.vault.delete(LEGACY_KEY);
    await engine().evaluate();
    await scene.vault.set(LEGACY_KEY, "   ");
    await engine().evaluate();
    expect(listMigrations(scene.db)).toEqual([]);
    expect(scene.fetches).toEqual([]);
    expect(loadSchedulerState(scene.db, LEGACY)).toBeNull();
  });

  test("production defaults (no built-in registry, empty continuity table) are a no-op", async () => {
    const { builtin: _b, continuityTable: _t, ...rest } = deps();
    await createMigrationEngine(rest).evaluate();
    await createMigrationEngine({ ...rest, builtin: null }).evaluate();
    expect(listMigrations(scene.db)).toEqual([]);
    expect(scene.fetches).toEqual([]);
    expect(loadSchedulerState(scene.db, LEGACY)).toBeNull();
    expect(getConnectorHealth(scene.db, LEGACY).state).toBe("not_configured");
  });

  test("a legacy id whose bundled connector is still compiled in is skipped: no row, no fetch, no pause", async () => {
    await engine({ isBundledConnector: (id) => id === LEGACY }).evaluate();
    expect(listMigrations(scene.db)).toEqual([]);
    expect(scene.fetches).toEqual([]);
    expect(loadSchedulerState(scene.db, LEGACY)).toBeNull();
    expect(JSON.stringify(scene.logs)).toContain("bundled");
  });

  test("the default bundled predicate is the real bundled registry: a still-bundled entry is skipped", async () => {
    const { isBundledConnector: _p, ...rest } = deps();
    await createMigrationEngine({
      ...rest,
      continuityTable: [{ ...scene.entry, legacyServiceId: "mercury" }],
    }).evaluate();
    expect(listMigrations(scene.db)).toEqual([]);
    expect(scene.fetches).toEqual([]);
  });

  test("prepare stages the verified package, writes no extension row, and pauses the legacy service", async () => {
    await engine().evaluate();
    const row = onlyRow();
    expect(row.state).toBe("awaiting_approval");
    expect(row.version).toBe("1.0.0");
    expect(row.treeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(row.stagePath?.startsWith(stageRootOf(row.id))).toBe(true);
    expect(existsSync(row.stagePath ?? "")).toBe(true);
    expect(listExtensions(scene.db)).toEqual([]);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    const health = getConnectorHealth(scene.db, LEGACY);
    expect(health.state).toBe("paused");
    expect(health.lastError).toBe(
      `Fixture Reader moved to an extension — run \`nimbus connector migrate accept ${row.id}\` or answer it on the Marketplace page of the desktop app (Pending migrations)`,
    );
  });

  test("offline -> failed with reason, readwise paused", async () => {
    scene.offline = true;
    // No scheduler_state row exists beforehand: the pause must still land (setPaused alone is an
    // UPDATE that silently does nothing without one).
    expect(loadSchedulerState(scene.db, LEGACY)).toBeNull();
    await engine().evaluate();
    const row = onlyRow();
    expect(row.state).toBe("failed");
    expect(row.error).toContain("ENOTFOUND");
    expect(row.stagePath).toBeNull();
    expect(existsSync(stageRootOf(row.id))).toBe(false);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    const health = getConnectorHealth(scene.db, LEGACY);
    expect(health.state).toBe("paused");
    expect(health.lastError).toContain("ENOTFOUND");
    expect(health.lastError).toContain("`nimbus connector migrate retry`");
  });

  test("offline with an existing scheduler row keeps its cursor and pauses it", async () => {
    pauseLegacyService(scene.db, LEGACY, "seed", NOW);
    scene.db.run("UPDATE scheduler_state SET cursor = ?, paused = 0 WHERE service_id = ?", [
      SEEDED_CURSOR,
      LEGACY,
    ]);
    scene.offline = true;
    await engine().evaluate();
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    expect(loadSchedulerState(scene.db, LEGACY)?.cursor).toBe(SEEDED_CURSOR);
  });

  test("a failed row is retried by the next evaluate", async () => {
    scene.offline = true;
    await engine().evaluate();
    const failed = onlyRow();
    scene.offline = false;
    await engine().evaluate();
    const row = onlyRow();
    expect(row.id).toBe(failed.id);
    expect(row.state).toBe("awaiting_approval");
  });

  test("permission drift from the table -> failed naming the field", async () => {
    await buildRegistry({ ...MANIFEST_EXTRA, permissions: { network: [HOST, "evil.example"] } });
    await engine().evaluate();
    const row = onlyRow();
    expect(row.state).toBe("failed");
    expect(row.error).toContain("permissions.network");
    expect(existsSync(stageRootOf(row.id))).toBe(false);
    expect(getConnectorHealth(scene.db, LEGACY).state).toBe("paused");
  });

  test("credential and item-type drift each name their field", async () => {
    await buildRegistry({ ...MANIFEST_EXTRA, credentials: { api_key: { env: "FIXTURE_KEY" } } });
    await engine().evaluate();
    expect(onlyRow().error).toContain("credentials");
    scene.db.run("DELETE FROM connector_migration");
    await buildRegistry({
      ...MANIFEST_EXTRA,
      sync: { contract: "1", intervalSeconds: 600, itemTypes: ["highlight"] },
    });
    await engine().evaluate();
    expect(onlyRow().error).toContain("sync.itemTypes");
  });

  test("an extension id installed for another entry -> failed, never telling the owner to remove it", async () => {
    const e = engine();
    await e.evaluate();
    await e.accept(onlyRow().id, consentThat(true, []));
    // A second legacy service bound to the same, now installed, extension id.
    const other = {
      ...scene.entry,
      legacyServiceId: "fixture_other",
      credentials: { token: LEGACY_KEY },
    };
    await engine({ continuityTable: [scene.entry, other] }).evaluate();
    const row = listMigrations(scene.db).find((r) => r.legacyServiceId === "fixture_other");
    expect(row?.state).toBe("failed");
    // Bound to the FIRST entry (fixture_reader), so not to this one: the not-official wording.
    expect(row?.error).toBe(
      `${EXT} already installed, but not as the official Fixture Reader extension this release moves Fixture Reader to; your Fixture Reader items are untouched — inspect it with \`nimbus extension list\``,
    );
    expect(getConnectorHealth(scene.db, "fixture_other").lastError).toBe(
      `${row?.error ?? ""} — run \`nimbus connector migrate retry\``,
    );
  });

  test("evaluate is idempotent", async () => {
    const e = engine();
    await Promise.all([e.evaluate(), e.evaluate()]);
    const first = onlyRow();
    const fetchesAfterFirst = scene.fetches.length;
    await e.evaluate();
    await engine().evaluate();
    expect(onlyRow()).toEqual(first);
    // An intact stage is not fetched again, by this engine or a fresh one.
    expect(scene.fetches).toHaveLength(fetchesAfterFirst);
    // Two concurrent calls fetched once: one index, one manifest, one package.
    expect(fetchesAfterFirst).toBe(3);
  });

  test("restart with missing stage re-prepares", async () => {
    await engine().evaluate();
    const first = onlyRow();
    rmSync(stageRootOf(first.id), { recursive: true, force: true });
    await engine().evaluate();
    const row = onlyRow();
    expect(row.id).toBe(first.id);
    expect(row.state).toBe("awaiting_approval");
    expect(row.treeDigest).toBe(first.treeDigest);
    expect(existsSync(row.stagePath ?? "")).toBe(true);
  });

  test("restart with a tampered stage -> failed with a digest reason, stage deleted", async () => {
    await engine().evaluate();
    const first = onlyRow();
    writeFileSync(join(first.stagePath ?? "", "dist", "index.js"), "export const pwned = 1;\n");
    await engine().evaluate();
    const row = onlyRow();
    expect(row.state).toBe("failed");
    expect(row.error).toContain("digest");
    expect(existsSync(stageRootOf(row.id))).toBe(false);
  });

  test("approved and declined rows are never prepared again", async () => {
    const e = engine();
    await e.evaluate();
    e.decline(onlyRow().id);
    const n = scene.fetches.length;
    await e.evaluate();
    expect(onlyRow().state).toBe("declined");
    expect(scene.fetches).toHaveLength(n);
  });
});

describe("fix round 1: a decline during evaluate's Vault read", () => {
  test("is not overwritten: no re-prepare, no orphan stage, no awaiting-approval pause", async () => {
    await engine().evaluate();
    const row = onlyRow();
    // A missing stage makes the next evaluate re-prepare — unless the decline below wins.
    rmSync(stageRootOf(row.id), { recursive: true, force: true });
    let e: MigrationEngine | undefined;
    let declinedOnce = false;
    const racing: NimbusVault = {
      ...scene.vault,
      get: async (key) => {
        if (!declinedOnce && e !== undefined) {
          declinedOnce = true;
          e.decline(row.id);
        }
        return scene.vault.get(key);
      },
    };
    e = engine({ vault: racing });
    const n = scene.fetches.length;
    await e.evaluate();
    expect(declinedOnce).toBe(true);
    expect(onlyRow().state).toBe("declined");
    expect(scene.fetches).toHaveLength(n);
    expect(existsSync(stageRootOf(row.id))).toBe(false);
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toContain("was declined");
  });
});

describe("branch coverage: the pause and the consent payload", () => {
  test("a known connector id takes its catalogue interval, and the clock defaults to now", () => {
    pauseLegacyService(scene.db, "github", "paused for a test");
    expect(loadSchedulerState(scene.db, "github")?.paused).toBe(1);
    expect(getConnectorHealth(scene.db, "github").lastError).toBe("paused for a test");
  });

  test("an entry with no display name and no network is described by its legacy id", async () => {
    await buildRegistry({ ...MANIFEST_EXTRA, permissions: {} });
    const { displayName: _name, ...nameless } = scene.entry;
    const table = [{ ...nameless, expectedPermissions: { network: [], read: [], write: [] } }];
    const e = engine({ continuityTable: table });
    await e.evaluate();
    const row = onlyRow();
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(
      awaitingApprovalReason(LEGACY, row.id),
    );
    const seen: MigrationConsentPayload[] = [];
    expect((await e.accept(row.id, consentThat(true, seen))).state).toBe("approved");
    expect(seen[0]?.network).toBe("no network access");
    expect(seen[0]?.summary).toContain(`${LEGACY} moved out of the built-in set`);
  });

  test("a decline for a row this release no longer migrates names the legacy id", async () => {
    await engine().evaluate();
    const row = onlyRow();
    const declined = engine({ continuityTable: [] }).decline(row.id);
    expect(declined.state).toBe("declined");
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toContain(`${LEGACY} stays off`);
  });
});
