import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listExtensions } from "../../automation/extension-store.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { resolveExtensionManifestPath } from "../manifest.ts";
import { installVerifiedRegistryPackage } from "../registry/install-from-registry.ts";
import { getRunGrant } from "../run-grant-store.ts";
import { computeExtensionTreeDigest } from "../tree-digest.ts";
import type { MigrationConsentPayload } from "./migration-engine.ts";
import { finishMigration, getMigration, listMigrations } from "./migration-store.ts";
import {
  CODE_ID,
  consentThat,
  EXT,
  HOST,
  LEGACY,
  NOW,
  setupMigrationEngineTests,
  throwNonError,
  thrownBy,
} from "./testing/migration-engine.test-helpers.ts";

const scene = setupMigrationEngineTests();
const { grantEnv, fakeSyncableFor, fakePause, engine, onlyRow, stageRootOf } = scene;

describe("fix round 1: accept checks the sync took over the LEGACY id", () => {
  async function acceptExpectingFailure(pattern: RegExp): Promise<string> {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    await expect(e.accept(row.id, consentThat(true, []))).rejects.toThrow(pattern);
    // Nothing half-approved: row failed, extension and grant gone, never resumed, still paused,
    // stage deleted, nothing left registered.
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
    expect(listExtensions(scene.db)).toEqual([]);
    expect(getRunGrant(scene.db, EXT)).toBeNull();
    expect(existsSync(join(scene.tmp, "data", "extensions", EXT))).toBe(false);
    expect(scene.resumed).toEqual([]);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    expect(getConnectorHealth(scene.db, LEGACY).state).toBe("paused");
    expect(existsSync(stageRootOf(row.id))).toBe(false);
    expect([...scene.registered.keys()]).toEqual([]);
    return getMigration(scene.db, row.id)?.error ?? "";
  }

  test("refresh registers nothing -> failed, not resumed", async () => {
    scene.registerMode = "none";
    const error = await acceptExpectingFailure(/ERR_EXTENSION_MIGRATION_FAILED.*not registered/);
    expect(error).toContain(`not registered under ${LEGACY}`);
  });

  test("refresh registers under ext_<slug> -> failed", async () => {
    scene.registerMode = "ext";
    const error = await acceptExpectingFailure(/ERR_EXTENSION_MIGRATION_FAILED.*own id/);
    expect(error).toContain(CODE_ID);
  });

  test("another syncable already holding the legacy id -> failed", async () => {
    scene.registered.set(LEGACY, "someone-else");
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    await expect(e.accept(row.id, consentThat(true, []))).rejects.toThrow(/already uses/);
    expect(listExtensions(scene.db)).toEqual([]);
    expect(scene.resumed).toEqual([]);
  });

  test("a throw after the grant (resume) leaves no half-approved state", async () => {
    const e = engine({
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
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
    expect(listExtensions(scene.db)).toEqual([]);
    expect(getRunGrant(scene.db, EXT)).toBeNull();
    expect(getConnectorHealth(scene.db, LEGACY).state).toBe("paused");
    expect([...scene.registered.keys()]).toEqual([]);
  });
});

describe("branch coverage: refusals and failures inside accept", () => {
  test("a row this release no longer migrates fails on accept", async () => {
    await engine().evaluate();
    const row = onlyRow();
    await expect(
      engine({ continuityTable: [] }).accept(row.id, consentThat(true, [])),
    ).rejects.toThrow(/ERR_EXTENSION_MIGRATION_FAILED: this release no longer migrates/);
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
  });

  test("a gateway with no built-in registry refuses accept and changes nothing", async () => {
    await engine().evaluate();
    const row = onlyRow();
    await expect(engine({ builtin: null }).accept(row.id, consentThat(true, []))).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_NO_REGISTRY/,
    );
    expect(getMigration(scene.db, row.id)?.state).toBe("awaiting_approval");
  });

  /**
   * Rewrites the staged tree and re-stamps the row's digest, so the stage is still "intact": this
   * is what a package that verified at prepare time but is unusable at accept time looks like.
   */
  async function prepareThenReshape(
    reshape: (root: string, manifestPath: string | undefined) => void,
  ): Promise<string> {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    const root = row.stagePath ?? "";
    reshape(root, resolveExtensionManifestPath(root));
    scene.db.run("UPDATE connector_migration SET tree_digest = ? WHERE id = ?", [
      computeExtensionTreeDigest(root),
      row.id,
    ]);
    const err = await thrownBy(() => e.accept(row.id, consentThat(true, [])));
    expect(err?.message).toMatch(/^ERR_EXTENSION_MIGRATION_FAILED: /);
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
    expect(listExtensions(scene.db)).toEqual([]);
    expect(existsSync(stageRootOf(row.id))).toBe(false);
    return err?.message ?? "";
  }

  function editManifest(
    manifestPath: string | undefined,
    edit: (m: Record<string, unknown>) => void,
  ): void {
    if (manifestPath === undefined) throw new Error("premise: a staged manifest");
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    edit(m);
    writeFileSync(manifestPath, JSON.stringify(m));
  }

  test("a staged package with no manifest fails", async () => {
    const error = await prepareThenReshape((_root, manifestPath) => {
      if (manifestPath !== undefined) rmSync(manifestPath);
    });
    expect(error).toContain("the staged package has no manifest");
  });

  test("a staged manifest that does not parse fails, naming why but not where", async () => {
    const error = await prepareThenReshape((_root, manifestPath) => {
      if (manifestPath !== undefined) writeFileSync(manifestPath, "{ not json");
    });
    expect(error).toContain("the staged manifest could not be read");
    expect(error).not.toContain(scene.tmp);
  });

  test("a staged manifest for another extension id is a difference", async () => {
    const error = await prepareThenReshape((_root, manifestPath) => {
      editManifest(manifestPath, (m) => {
        m["id"] = "com.example.other";
      });
    });
    expect(error).toContain("id differs");
  });

  test("a staged manifest that widens the network grant is a difference found at accept", async () => {
    const error = await prepareThenReshape((_root, manifestPath) => {
      editManifest(manifestPath, (m) => {
        m["permissions"] = { network: [HOST, "evil.example"] };
      });
    });
    expect(error).toContain("permissions.network differs");
  });

  test("a staged package whose entry file is gone fails after the prompt", async () => {
    const error = await prepareThenReshape((root) => {
      rmSync(join(root, "dist", "index.js"));
    });
    expect(error).toContain("the staged package has no entry file");
  });

  test("an install that throws fails the row, whatever it throws", async () => {
    for (const thrower of [
      (): never => {
        throw new Error("disk full");
      },
      throwNonError,
    ]) {
      scene.db.run("DELETE FROM connector_migration");
      const e = engine({ installVerified: async () => thrower() });
      await e.evaluate();
      const row = onlyRow();
      await expect(e.accept(row.id, consentThat(true, []))).rejects.toThrow(
        /the extension could not be installed/,
      );
      expect(getMigration(scene.db, row.id)?.state).toBe("failed");
    }
  });

  test("a run approval that cannot be recorded undoes the install and fails the row", async () => {
    let broken = false;
    const base = grantEnv();
    const e = engine({
      env: {
        ...base,
        realpath: (p) => {
          if (broken) throw new Error("realpath unavailable");
          return base.realpath(p);
        },
      },
      installVerified: async (d, pkg, channel) => {
        const out = await installVerifiedRegistryPackage(d, pkg, channel);
        broken = true;
        return out;
      },
    });
    await e.evaluate();
    const row = onlyRow();
    await expect(e.accept(row.id, consentThat(true, []))).rejects.toThrow(
      /the run approval could not be recorded/,
    );
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
    expect(listExtensions(scene.db)).toEqual([]);
    expect(getRunGrant(scene.db, EXT)).toBeNull();
  });

  test("a row that changed while it was being approved fails and undoes the install", async () => {
    let rowId = "";
    const e = engine({
      scheduler: {
        resume: () => {
          finishMigration(scene.db, rowId, "declined", null, NOW);
        },
        pause: fakePause,
        syncableFor: fakeSyncableFor,
      },
    });
    await e.evaluate();
    rowId = onlyRow().id;
    await expect(e.accept(rowId, consentThat(true, []))).rejects.toThrow(
      /changed while it was being approved; the install was undone/,
    );
    expect(listExtensions(scene.db)).toEqual([]);
    expect(getRunGrant(scene.db, EXT)).toBeNull();
  });

  test("a registration failure with a plain thrown value and an unremovable tree still fails the row", async () => {
    const e = engine({
      removeInstallTree: () => throwNonError(),
      scheduler: {
        resume: () => throwNonError(),
        pause: fakePause,
        syncableFor: fakeSyncableFor,
      },
    });
    await e.evaluate();
    const row = onlyRow();
    await expect(e.accept(row.id, consentThat(true, []))).rejects.toThrow(
      /not-an-error-object; the install was undone/,
    );
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
    expect(JSON.stringify(scene.logs)).toContain("could not be removed from disk");
  });

  test("a leftover install that cannot be removed with a plain thrown value fails the row", async () => {
    const e = engine({ removeInstallTree: () => throwNonError() });
    await e.evaluate();
    const id = onlyRow().id;
    mkdirSync(join(scene.tmp, "data", "extensions", EXT), { recursive: true });
    await expect(e.accept(id, consentThat(true, []))).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_FAILED/,
    );
    expect(getMigration(scene.db, id)?.state).toBe("failed");
  });

  test("a second legacy service bound to an already installed extension fails before any prompt and leaves the first install alone", async () => {
    const other = { ...scene.entry, legacyServiceId: "fixture_other" };
    const e = engine({ continuityTable: [scene.entry, other] });
    await e.evaluate();
    const rows = listMigrations(scene.db);
    expect(rows).toHaveLength(2);
    const firstRow = rows.find((r) => r.legacyServiceId === LEGACY);
    const otherRow = rows.find((r) => r.legacyServiceId === "fixture_other");
    expect((await e.accept(firstRow?.id ?? "", consentThat(true, []))).state).toBe("approved");
    const installedBefore = listExtensions(scene.db).map((r) => r.id);
    expect(installedBefore).toEqual([EXT]);
    const grantBefore = getRunGrant(scene.db, EXT);
    expect(grantBefore).not.toBeNull();
    const seen: MigrationConsentPayload[] = [];
    const err = await thrownBy(() => e.accept(otherRow?.id ?? "", consentThat(true, seen)));
    expect(err?.message).toContain(`${EXT} already installed, but not as the official`);
    expect(err?.message).not.toContain("remove");
    // No prompt was raised for a question that cannot succeed.
    expect(seen).toEqual([]);
    expect(getMigration(scene.db, otherRow?.id ?? "")?.state).toBe("failed");
    // The first migration's extension and run grant survive, and it stays approved.
    expect(listExtensions(scene.db).map((r) => r.id)).toEqual([EXT]);
    expect(getRunGrant(scene.db, EXT)).toEqual(grantBefore);
    expect(getMigration(scene.db, firstRow?.id ?? "")?.state).toBe("approved");
  });
});
