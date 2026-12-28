import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import pino from "pino";
import { listExtensions } from "../../automation/extension-store.ts";
import { createExtensionCredentialsResolver } from "../../connectors/extension-sync/extension-identity.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { createExtensionSyncRegistrar } from "../../platform/register-extension-sync.ts";
import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import { preflightRefusal, SyncScheduler } from "../../sync/scheduler.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { unboundSyncCapabilities } from "../../sync/sync-capabilities.ts";
import { getRunGrant } from "../run-grant-store.ts";
import type { MigrationConsentPayload } from "./migration-engine.ts";
import { recordMigrationFailed } from "./migration-store.ts";
import {
  consentThat,
  EXT,
  LEGACY,
  NOW,
  reachRunner,
  setupInstalledExtension,
  setupInstalledExtensionSeedLegacyItems,
  setupMigrationEngineTests,
} from "./testing/migration-engine.test-helpers.ts";

const scene = setupMigrationEngineTests();
const { extraCleanups, engine, onlyRow, stageRootOf } = scene;

describe("Task 7.4: an extension that is already installed (replaces ruling B9)", () => {
  const { seedLegacyItems, legacyItemCount } = setupInstalledExtensionSeedLegacyItems(scene);

  const { installedAndApproved, awaitingRow } = setupInstalledExtension(scene);

  test("installed + bound + matching grant -> approved, resumed, no fetch, no prompt (evaluate)", async () => {
    await installedAndApproved();
    seedLegacyItems();
    await engine().evaluate();
    const row = onlyRow();
    expect(row.state).toBe("approved");
    expect(row.error).toBeNull();
    expect(row.stagePath).toBeNull();
    expect(scene.fetches).toEqual([]);
    expect(scene.resumed).toEqual([LEGACY]);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(0);
    expect(legacyItemCount()).toBe(2);
    // Terminal: the next evaluation leaves it alone.
    await engine().evaluate();
    expect(onlyRow()).toEqual(row);
    expect(scene.fetches).toEqual([]);
  });

  test("a failed row left by the B9 wording is finished approved by the next evaluate", async () => {
    await installedAndApproved();
    recordMigrationFailed(
      scene.db,
      {
        id: "old-1",
        legacyServiceId: LEGACY,
        extensionId: EXT,
        error: `${EXT} already installed — remove it, then \`nimbus connector migrate retry\``,
      },
      NOW,
    );
    await engine().evaluate();
    const row = onlyRow();
    expect(row.id).toBe("old-1");
    expect(row.state).toBe("approved");
    expect(scene.fetches).toEqual([]);
    expect(scene.resumed).toEqual([LEGACY]);
  });

  test("installed + bound + matching grant -> accept finishes approved with no prompt and no stage", async () => {
    await installedAndApproved();
    const id = awaitingRow();
    // M6: prepared for another release — the row must end up naming what is INSTALLED.
    scene.db.run("UPDATE connector_migration SET version = ?, tree_digest = ? WHERE id = ?", [
      "0.9.0",
      "a".repeat(64),
      id,
    ]);
    mkdirSync(stageRootOf(id), { recursive: true });
    const grantBefore = getRunGrant(scene.db, EXT);
    const seen: MigrationConsentPayload[] = [];
    const out = await engine().accept(id, consentThat(true, seen));
    expect(out.state).toBe("approved");
    const installedRow = listExtensions(scene.db).find((r) => r.id === EXT);
    expect(out.version).toBe(installedRow?.version ?? "");
    expect(out.treeDigest).toBe(installedRow?.tree_digest ?? "");
    expect(seen).toEqual([]);
    expect(scene.fetches).toEqual([]);
    expect(scene.resumed).toEqual([LEGACY]);
    expect(existsSync(stageRootOf(id))).toBe(false);
    expect(getRunGrant(scene.db, EXT)).toEqual(grantBefore);
  });

  test("already-installed accept pauses with the confine reason", async () => {
    await installedAndApproved();
    const id = awaitingRow();
    const REASON = `sandbox cannot confine this extension: no bwrap — fix it (see \`nimbus doctor\`), then run \`nimbus connector resume ${LEGACY}\``;
    scene.preflightAnswer = () => REASON;
    const out = await engine().accept(id, consentThat(true, []));
    expect(out.state).toBe("approved");
    expect(scene.resumed).toEqual([]);
    expect(scene.pausedCalls).toEqual([[LEGACY, REASON]]);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    expect(getConnectorHealth(scene.db, LEGACY).state).toBe("paused");
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(REASON);
  });

  test("already-installed evaluate pauses with the confine reason too", async () => {
    await installedAndApproved();
    const REASON = "sandbox cannot confine this extension: no helper";
    scene.preflightAnswer = () => REASON;
    await engine().evaluate();
    expect(onlyRow().state).toBe("approved");
    expect(scene.resumed).toEqual([]);
    expect(scene.pausedCalls).toEqual([[LEGACY, REASON]]);
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(REASON);
  });

  test("already-installed evaluate before the registrar registers: the later registration pauses an unconfinable sync", async () => {
    await installedAndApproved();
    const REASON = "the sandbox helper is not installed";
    const sched = new SyncScheduler({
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
    });
    extraCleanups.push(() => sched.stop());
    const meshCalls: string[] = [];
    const registrar = createExtensionSyncRegistrar({
      db: scene.db,
      vault: scene.vault,
      scheduler: sched,
      mesh: {
        callExtensionSyncTool: async (id) => {
          meshCalls.push(id);
          return { status: "ok", items: [], cursor: null, hasMore: false };
        },
      },
      sandbox: reachRunner(() => REASON),
      runtimeReadPaths: () => [join(scene.tmp, "bun-bin")],
      table: [scene.entry],
    });
    // Nothing is registered yet, so evaluate's finish has no preflight to ask and resumes.
    await engine({ extensionSync: registrar, scheduler: sched }).evaluate();
    expect(onlyRow().state).toBe("approved");
    expect(sched.syncableFor(LEGACY)).toBeUndefined();
    expect(getConnectorHealth(scene.db, LEGACY).state).not.toBe("paused");

    registrar.refresh(EXT);
    const syncable = sched.syncableFor(LEGACY);
    if (syncable === undefined) throw new Error("premise: registered under the legacy id");
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    const health = getConnectorHealth(scene.db, LEGACY);
    expect(health.state).toBe("paused");
    expect(health.lastError).toContain(`sandbox cannot confine this extension: ${REASON}`);
    expect(health.lastError).toBe(preflightRefusal(syncable) ?? "premise: the preflight refuses");
    expect(meshCalls).toEqual([]);
  });

  test("M1: installed files changed on disk since approval -> stale, not approved", async () => {
    await installedAndApproved();
    const installPath = listExtensions(scene.db).find((r) => r.id === EXT)?.install_path ?? "";
    writeFileSync(join(installPath, "dist", "index.js"), "export const changed = 1;\n");
    await engine().evaluate();
    const row = onlyRow();
    expect(row.state).toBe("failed");
    expect(row.error).toContain(`\`nimbus extension approve ${EXT}\``);
    expect(scene.resumed).toEqual([]);
    expect(scene.fetches).toEqual([]);
  });
});
