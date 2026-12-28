/**
 * The migration state machine (Readwise unbundling spec § 7.2): evaluate → prepare (fetch, verify,
 * stage, pause) → one `extension.migrate` prompt → install + grant + register + resume.
 *
 * Every test uses a FIXTURE continuity entry whose legacy id (`fixture_reader`) is not a bundled
 * connector (ruling B3): while bundled Readwise is compiled in, the engine skips `readwise`
 * entirely. The test names the plan gave in Readwise terms are kept, and made true for the fixture.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { listExtensions } from "../../automation/extension-store.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { installVerifiedRegistryPackage } from "../registry/install-from-registry.ts";
import { getRunGrant } from "../run-grant-store.ts";
import type { MigrationConsentPayload } from "./migration-engine.ts";
import { getMigration } from "./migration-store.ts";
import {
  consentThat,
  EXT,
  LEGACY,
  LEGACY_KEY,
  setupInstalledExtension,
  setupMigrationEngineTests,
  TOKEN,
  thrownBy,
} from "./testing/migration-engine.test-helpers.ts";

const scene = setupMigrationEngineTests();
const { engine, onlyRow, stageRootOf } = scene;

describe("accept", () => {
  test("accept is one prompt", async () => {
    const e = engine();
    await e.evaluate();
    const seen: MigrationConsentPayload[] = [];
    const out = await e.accept(onlyRow().id, consentThat(true, seen));
    expect(out.state).toBe("approved");
    expect(seen).toHaveLength(1);
    // The install was gated (its audit row is `approved`, not `not_required`) by that same decision;
    // nothing else asked the owner anything.
    const audit = scene.db
      .query("SELECT action_type, hitl_status FROM audit_log WHERE hitl_status != 'not_required'")
      .all() as Array<{ action_type: string; hitl_status: string }>;
    expect(audit).toEqual([{ action_type: "extension.install_complete", hitl_status: "approved" }]);
  });

  test("accept installs, grants with readwise.token, no re-entry", async () => {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    await e.accept(row.id, consentThat(true, []));
    const installed = listExtensions(scene.db).find((r) => r.id === EXT);
    expect(installed?.tree_digest).toBe(row.treeDigest ?? "");
    const grant = getRunGrant(scene.db, EXT);
    expect(grant?.credentials_json).toBe(
      `{"token":{"env":"FIXTURE_TOKEN","vaultKey":"${LEGACY_KEY}"}}`,
    );
    expect(grant?.model_access).toBe(0);
    expect(await scene.vault.get(LEGACY_KEY)).toBe(TOKEN);
    expect(scene.refreshed).toEqual([EXT]);
    expect(scene.resumed).toEqual([LEGACY]);
    const done = getMigration(scene.db, row.id);
    expect(done?.state).toBe("approved");
    expect(done?.stagePath).toBeNull();
    expect(existsSync(stageRootOf(row.id))).toBe(false);
  });

  test("accept clears scheduler_state.paused", async () => {
    const e = engine();
    await e.evaluate();
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    await e.accept(onlyRow().id, consentThat(true, []));
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(0);
    expect(getConnectorHealth(scene.db, LEGACY).state).not.toBe("paused");
  });

  test("tampered stage fails accept", async () => {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    writeFileSync(join(row.stagePath ?? "", "dist", "index.js"), "export const pwned = 1;\n");
    const seen: MigrationConsentPayload[] = [];
    await expect(e.accept(row.id, consentThat(true, seen))).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_FAILED.*digest/,
    );
    expect(seen).toEqual([]);
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
    expect(listExtensions(scene.db)).toEqual([]);
    expect(getRunGrant(scene.db, EXT)).toBeNull();
    expect(existsSync(stageRootOf(row.id))).toBe(false);
    expect(getConnectorHealth(scene.db, LEGACY).state).toBe("paused");
  });

  test("a stage tampered while the prompt is open fails after consent and installs nothing", async () => {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    const out = e.accept(row.id, async () => {
      writeFileSync(join(row.stagePath ?? "", "extra.js"), "1;\n");
      return true;
    });
    await expect(out).rejects.toThrow(/ERR_EXTENSION_MIGRATION_FAILED/);
    expect(listExtensions(scene.db)).toEqual([]);
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
  });

  test("an install whose tree digest differs from the staged one is undone and the row fails", async () => {
    // The stage changes between the post-prompt re-digest and the copy: only the post-install
    // equality can see it.
    const e = engine({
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
    expect(existsSync(join(scene.tmp, "data", "extensions", EXT))).toBe(false);
    expect(listExtensions(scene.db)).toEqual([]);
    expect(getRunGrant(scene.db, EXT)).toBeNull();
    expect(getMigration(scene.db, row.id)?.state).toBe("failed");
  });

  test("a consent that is not given leaves the row awaiting approval, the stage in place, nothing installed", async () => {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    await expect(e.accept(row.id, consentThat(false, []))).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_NOT_APPROVED/,
    );
    expect(getMigration(scene.db, row.id)?.state).toBe("awaiting_approval");
    expect(existsSync(row.stagePath ?? "")).toBe(true);
    expect(listExtensions(scene.db)).toEqual([]);
  });

  test("accept and decline refuse a row that is not awaiting approval, and an unknown id", async () => {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    await e.accept(row.id, consentThat(true, []));
    await expect(e.accept(row.id, consentThat(true, []))).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_NOT_PENDING/,
    );
    expect(() => e.decline(row.id)).toThrow(/ERR_EXTENSION_MIGRATION_NOT_PENDING/);
    await expect(e.accept("nope", consentThat(true, []))).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_NOT_FOUND/,
    );
    expect(() => e.decline("nope")).toThrow(/ERR_EXTENSION_MIGRATION_NOT_FOUND/);
  });

  test("a second accept while the first is prompting is refused as busy", async () => {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    let release: (v: boolean) => void = () => {};
    let prompted: () => void = () => {};
    const asked = new Promise<void>((r) => (prompted = r));
    const first = e.accept(row.id, () => {
      prompted();
      return new Promise<boolean>((r) => (release = r));
    });
    await expect(e.accept(row.id, consentThat(true, []))).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_BUSY/,
    );
    expect(() => e.decline(row.id)).toThrow(/ERR_EXTENSION_MIGRATION_BUSY/);
    // The first accept reads the Vault (C11) before it prompts: answer only once it is prompting.
    await asked;
    await expect(e.accept(row.id, consentThat(true, []))).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_BUSY/,
    );
    release(true);
    expect((await first).state).toBe("approved");
  });

  test("the runtime switch off refuses before the prompt and changes nothing", async () => {
    await engine().evaluate();
    const row = onlyRow();
    const seen: MigrationConsentPayload[] = [];
    await expect(
      engine({ runtimeEnabled: false }).accept(row.id, consentThat(true, seen)),
    ).rejects.toThrow(/ERR_EXTENSION_MIGRATION_RUNTIME_DISABLED/);
    expect(seen).toEqual([]);
    expect(getMigration(scene.db, row.id)?.state).toBe("awaiting_approval");
  });

  test("a legacy id that is (again) bundled refuses accept without prompting", async () => {
    await engine().evaluate();
    const row = onlyRow();
    const seen: MigrationConsentPayload[] = [];
    await expect(
      engine({ isBundledConnector: () => true }).accept(row.id, consentThat(true, seen)),
    ).rejects.toThrow(/ERR_EXTENSION_MIGRATION_BUNDLED/);
    expect(seen).toEqual([]);
  });

  test("restart with missing stage: accept before re-evaluation fails rather than installing", async () => {
    await engine().evaluate();
    const row = onlyRow();
    rmSync(stageRootOf(row.id), { recursive: true, force: true });
    await expect(engine().accept(row.id, consentThat(true, []))).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_FAILED/,
    );
    expect(listExtensions(scene.db)).toEqual([]);
  });
});

describe("Task 7.4: an extension that is already installed (replaces ruling B9)", () => {
  const { installedAndApproved, awaitingRow } = setupInstalledExtension(scene);

  test("installed, not bound -> accept fails before the prompt without 'remove it'", async () => {
    await installedAndApproved();
    scene.db.run("UPDATE extension SET source_root_fingerprint = ? WHERE id = ?", [
      "f".repeat(32),
      EXT,
    ]);
    const id = awaitingRow();
    const seen: MigrationConsentPayload[] = [];
    const err = await thrownBy(() => engine().accept(id, consentThat(true, seen)));
    expect(err?.message).toContain(`${EXT} already installed`);
    expect(err?.message).not.toContain("remove");
    expect(seen).toEqual([]);
    expect(getMigration(scene.db, id)?.state).toBe("failed");
  });
});
