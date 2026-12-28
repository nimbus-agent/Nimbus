import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import pino from "pino";
import { listExtensions } from "../../automation/extension-store.ts";
import { createExtensionCredentialsResolver } from "../../connectors/extension-sync/extension-identity.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { createExtensionSyncRegistrar } from "../../platform/register-extension-sync.ts";
import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import { SyncScheduler } from "../../sync/scheduler.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { unboundSyncCapabilities } from "../../sync/sync-capabilities.ts";
import { installVerifiedRegistryPackage } from "../registry/install-from-registry.ts";
import { getRunGrant } from "../run-grant-store.ts";
import {
  awaitingApprovalReason,
  type MigrationConsentPayload,
  pauseLegacyService,
} from "./migration-engine.ts";
import { getMigration } from "./migration-store.ts";
import {
  consentThat,
  EXT,
  LEGACY,
  LEGACY_KEY,
  NOW,
  reachRunner,
  SEEDED_CURSOR,
  setupMigrationEngineTests,
} from "./testing/migration-engine.test-helpers.ts";

const scene = setupMigrationEngineTests();
const { extraCleanups, fakeSyncableFor, fakePause, deps, engine, onlyRow, stageRootOf } = scene;

describe("in place", () => {
  test("approved migration upgrades readwise items in place", async () => {
    // Bundled-style rows and scheduler row for the (fixture) legacy service, as the bundled
    // connector left them: bare numeric highlight ids, `book/<id>` book ids, the resting cursor.
    for (const [type, externalId] of [
      ["highlight", "101"],
      ["highlight", "102"],
      ["book", "book/7"],
    ] as const) {
      upsertIndexedItem(scene.db, {
        service: LEGACY,
        type,
        externalId,
        title: `old ${externalId}`,
        modifiedAt: 1,
        syncedAt: 1,
      });
    }
    pauseLegacyService(scene.db, LEGACY, "seed", NOW);
    scene.db.run("UPDATE scheduler_state SET cursor = ?, paused = 0 WHERE service_id = ?", [
      SEEDED_CURSOR,
      LEGACY,
    ]);
    const idsBefore = (
      scene.db.query("SELECT id FROM item WHERE service = ? ORDER BY id").all(LEGACY) as Array<{
        id: string;
      }>
    ).map((r) => r.id);

    const egress: Array<{ destination: string; method: string }> = [];
    const sched = new SyncScheduler(
      {
        ...unboundSyncCapabilities(),
        db: scene.db,
        vault: scene.vault,
        logger: pino({ level: "silent" }),
        rateLimiter: new ProviderRateLimiter(),
        sandboxCwd: os.tmpdir(),
        credentialFor: () => ({ credential: "personal" }),
        runTeamList: async () => [],
        depth: "full",
        extensionCredentialsFor: createExtensionCredentialsResolver(scene.db, [scene.entry]),
      },
      undefined,
      { appendSyncEgress: (r) => egress.push(r) },
    );
    extraCleanups.push(() => sched.stop());
    const cursorsSeen: Array<string | null> = [];
    const registrar = createExtensionSyncRegistrar({
      db: scene.db,
      vault: scene.vault,
      scheduler: sched,
      mesh: {
        callExtensionSyncTool: async (_id, req) => {
          cursorsSeen.push(req.cursor);
          return {
            status: "ok",
            items: [
              {
                type: "highlight",
                externalId: "101",
                title: "new 101",
                modifiedAt: 9,
                metadata: {},
              },
              {
                type: "highlight",
                externalId: "102",
                title: "new 102",
                modifiedAt: 9,
                metadata: {},
              },
              {
                type: "book",
                externalId: "book/7",
                title: "new book",
                modifiedAt: 9,
                metadata: {},
              },
            ],
            cursor: null,
            hasMore: false,
          };
        },
      },
      sandbox: reachRunner(() => null),
      runtimeReadPaths: () => [join(scene.tmp, "bun-bin")],
      table: [scene.entry],
    });

    const e = engine({ extensionSync: registrar, scheduler: sched });
    await e.evaluate();
    await e.accept(onlyRow().id, consentThat(true, []));
    expect(sched.syncableFor(LEGACY)).toBeDefined();
    await sched.forceSync(LEGACY);

    const after = scene.db
      .query("SELECT id, title FROM item WHERE service = ? ORDER BY id")
      .all(LEGACY) as Array<{ id: string; title: string }>;
    expect(after.map((r) => r.id)).toEqual(idsBefore);
    expect(after.map((r) => r.title)).toEqual(["new 101", "new 102", "new book"].sort());
    expect((scene.db.query("SELECT COUNT(*) AS n FROM item").get() as { n: number }).n).toBe(
      idsBefore.length,
    );
    expect(cursorsSeen).toEqual([SEEDED_CURSOR]);
    expect(loadSchedulerState(scene.db, LEGACY)?.cursor).toBe(SEEDED_CURSOR);
    expect(egress).toHaveLength(1);
    expect(readdirSync(join(scene.tmp, "data", "migrations"))).toEqual([]);
  });
});

describe("fix round 1: retry (B10)", () => {
  test("after decline, boot evaluate does not re-prepare", async () => {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    e.decline(row.id);
    const n = scene.fetches.length;
    await e.evaluate();
    await engine().evaluate();
    expect(onlyRow().state).toBe("declined");
    expect(scene.fetches).toHaveLength(n);
    expect(existsSync(stageRootOf(row.id))).toBe(false);
    // The declined note names the way back.
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toContain(
      "`nimbus connector migrate retry` to change your mind",
    );
  });

  test("retry re-prepares a declined row", async () => {
    const e = engine();
    await e.evaluate();
    const declined = e.decline(onlyRow().id);
    await e.retry();
    const row = onlyRow();
    expect(row.id).toBe(declined.id);
    expect(row.state).toBe("awaiting_approval");
    expect(existsSync(row.stagePath ?? "")).toBe(true);
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(
      awaitingApprovalReason("Fixture Reader", row.id),
    );
    // …and it can then be accepted.
    expect((await e.accept(row.id, consentThat(true, []))).state).toBe("approved");
  });

  test("retry re-prepares a failed row", async () => {
    scene.offline = true;
    await engine().evaluate();
    expect(onlyRow().state).toBe("failed");
    scene.offline = false;
    await engine().retry();
    expect(onlyRow().state).toBe("awaiting_approval");
  });

  test("retry on an approved row is a no-op", async () => {
    const e = engine();
    await e.evaluate();
    await e.accept(onlyRow().id, consentThat(true, []));
    const before = onlyRow();
    const n = scene.fetches.length;
    await e.retry();
    expect(onlyRow()).toEqual(before);
    expect(scene.fetches).toHaveLength(n);
  });

  test("retry with no Vault credential prepares nothing, even for a declined row", async () => {
    const e = engine();
    await e.evaluate();
    e.decline(onlyRow().id);
    await scene.vault.delete(LEGACY_KEY);
    await e.retry();
    expect(onlyRow().state).toBe("declined");
  });
});

describe("Task 5.4 M1: an undone install whose files cannot be removed still fails the row", () => {
  const ebusy = (): never => {
    const err = new Error("EBUSY: resource busy or locked, rmdir 'x'") as NodeJS.ErrnoException;
    err.code = "EBUSY";
    throw err;
  };

  test("a throw after the grant with a throwing removal: unregistered, failed, still paused", async () => {
    const e = engine({
      removeInstallTree: ebusy,
      scheduler: {
        resume: () => {
          throw new Error("scheduler stopped");
        },
        pause: fakePause,
        syncableFor: fakeSyncableFor,
      },
    });
    await e.evaluate();
    const row = onlyRow();
    await expect(e.accept(row.id, consentThat(true, []))).rejects.toThrow(/scheduler stopped/);
    // The unregister ran: the registrar was refreshed again after the undo and holds nothing.
    expect([...scene.registered.keys()]).toEqual([]);
    expect(scene.refreshed.filter((id) => id === EXT)).toHaveLength(2);
    // failAccept ran: the row failed and the legacy service stays paused with the reason.
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toContain("scheduler stopped");
    // The rows went first, so the leftover files can never run.
    expect(listExtensions(scene.db)).toEqual([]);
    expect(getRunGrant(scene.db, EXT)).toBeNull();
    expect(JSON.stringify(scene.logs)).toContain("could not be removed from disk");
  });

  test("a tree-digest mismatch with a throwing removal still fails the row", async () => {
    const e = engine({
      removeInstallTree: ebusy,
      installVerified: async (d, pkg, channel) => {
        writeFileSync(join(pkg.sourceRoot, "late.js"), "1;\n");
        return installVerifiedRegistryPackage(d, pkg, channel);
      },
    });
    await e.evaluate();
    const row = onlyRow();
    await expect(e.accept(row.id, consentThat(true, []))).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_FAILED.*digest/,
    );
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
    expect(listExtensions(scene.db)).toEqual([]);
  });
});

describe("Task 5.4 fix round 1: no stored or thrown text names a path; a leftover install is handled", () => {
  test("a failure whose error names a path with a space stores a path-free row error and paused reason", async () => {
    // A data root with a space in it, as macOS's `~/Library/Application Support/Nimbus` has, and an
    // UNQUOTED path under it: only the known-root pass can tell where that path ends.
    const dataDir = join(scene.tmp, "Application Support", "Nimbus", "data");
    const leaky = join(dataDir, "migrations", "x", "index.json");
    const e = engine({
      dataDir,
      extensionsDir: join(dataDir, "extensions"),
      fetch: {
        ...deps().fetch,
        fetchFn: async () => {
          throw new Error(`ENOENT: no such file or directory, open ${leaky}`);
        },
      },
    });
    await e.evaluate();
    const row = onlyRow();
    expect(row.state).toBe("failed");
    const reason = getConnectorHealth(scene.db, LEGACY).lastError ?? "";
    for (const text of [row.error ?? "", reason]) {
      expect(text).toContain("<path>");
      expect(text).not.toContain(scene.tmp);
      expect(text).not.toContain("Support");
    }
  });

  test("a leftover install directory with no extension row is removed before the prompt, and accept succeeds", async () => {
    const e = engine();
    await e.evaluate();
    const leftover = join(scene.tmp, "data", "extensions", EXT);
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, "stale.js"), "1;\n");
    const seen: MigrationConsentPayload[] = [];
    const row = await e.accept(onlyRow().id, consentThat(true, seen));
    expect(row.state).toBe("approved");
    expect(seen).toHaveLength(1);
    expect(existsSync(join(leftover, "stale.js"))).toBe(false);
  });

  test("a leftover that cannot be removed fails the row with an actionable, path-free message and no prompt", async () => {
    const e = engine({
      removeInstallTree: () => {
        throw new Error("EPERM: operation not permitted");
      },
    });
    await e.evaluate();
    const id = onlyRow().id;
    const leftover = join(scene.tmp, "data", "extensions", EXT);
    mkdirSync(leftover, { recursive: true });
    const seen: MigrationConsentPayload[] = [];
    const err = await e.accept(id, consentThat(true, seen)).then(
      () => undefined,
      (x: unknown) => x as Error,
    );
    expect(err?.message).toMatch(/^ERR_EXTENSION_MIGRATION_FAILED: /);
    expect(err?.message).toContain(`"${EXT}" folder`);
    expect(err?.message).toContain("nimbus connector migrate retry");
    expect(err?.message).not.toContain(scene.tmp);
    expect(seen).toEqual([]);
    expect(getMigration(scene.db, id)?.state).toBe("failed");
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toContain(EXT);
  });
});
