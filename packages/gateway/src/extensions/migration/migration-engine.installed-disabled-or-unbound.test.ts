import { describe, expect, test } from "bun:test";
import { listExtensions, setExtensionEnabled } from "../../automation/extension-store.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { deleteRunGrant, getRunGrant, upsertRunGrant } from "../run-grant-store.ts";
import type { MigrationConsentPayload } from "./migration-engine.ts";
import { getMigration } from "./migration-store.ts";
import {
  CODE_ID,
  consentThat,
  EXT,
  LEGACY,
  LEGACY_KEY,
  setupInstalledExtension,
  setupInstalledExtensionSeedLegacyItems,
  setupMigrationEngineTests,
  TOKEN,
  thrownBy,
} from "./testing/migration-engine.test-helpers.ts";

const scene = setupMigrationEngineTests();
const { engine, onlyRow } = scene;

describe("Task 7.4: an extension that is already installed (replaces ruling B9)", () => {
  const APPROVE_HINT = `run \`nimbus extension approve ${EXT}\` to resume sync`;

  const { seedLegacyItems, legacyItemCount } = setupInstalledExtensionSeedLegacyItems(scene);

  const { installedAndApproved, awaitingRow } = setupInstalledExtension(scene);

  function makeGrantStale(kind: "credentials" | "digest" | "missing"): void {
    const grant = getRunGrant(scene.db, EXT);
    if (grant === null) throw new Error("premise: a run grant");
    if (kind === "missing") {
      deleteRunGrant(scene.db, EXT);
      return;
    }
    upsertRunGrant(
      scene.db,
      kind === "credentials"
        ? {
            ...grant,
            // C10: an install approved before the binding existed stores the extension's own key.
            credentials_json: `{"token":{"env":"FIXTURE_TOKEN","vaultKey":"ext.${CODE_ID}.token"}}`,
          }
        : { ...grant, tree_digest: "0".repeat(64) },
    );
  }

  const DISABLED = `${EXT} is installed but disabled — run \`nimbus extension enable ${EXT}\` to resume sync`;

  test("M4: bound + current grant but disabled -> approved, legacy paused naming extension enable (evaluate)", async () => {
    await installedAndApproved();
    setExtensionEnabled(scene.db, EXT, false);
    await engine().evaluate();
    expect(onlyRow().state).toBe("approved");
    expect(scene.resumed).toEqual([]);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(1);
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(DISABLED);
    expect(scene.fetches).toEqual([]);
  });

  test("M4: bound + current grant but disabled -> accept approves with no prompt, legacy paused naming enable", async () => {
    await installedAndApproved();
    setExtensionEnabled(scene.db, EXT, false);
    const id = awaitingRow();
    const seen: MigrationConsentPayload[] = [];
    expect((await engine().accept(id, consentThat(true, seen))).state).toBe("approved");
    expect(seen).toEqual([]);
    expect(scene.resumed).toEqual([]);
    expect(getConnectorHealth(scene.db, LEGACY).lastError).toBe(DISABLED);
  });

  for (const kind of ["credentials", "digest", "missing"] as const) {
    test(`installed + bound, ${kind} grant stale -> failed naming extension approve; items untouched`, async () => {
      await installedAndApproved();
      seedLegacyItems();
      makeGrantStale(kind);
      await engine().evaluate();
      const row = onlyRow();
      expect(row.state).toBe("failed");
      expect(row.error).toContain(`\`nimbus extension approve ${EXT}\``);
      expect(row.error).not.toContain("remove");
      expect(scene.fetches).toEqual([]);
      expect(scene.resumed).toEqual([]);
      // Ends with the stale-grant hint, so the re-approval itself resumes sync (ruling B39).
      const health = getConnectorHealth(scene.db, LEGACY);
      expect(health.state).toBe("paused");
      expect(health.lastError?.endsWith(APPROVE_HINT)).toBe(true);
      expect(legacyItemCount()).toBe(2);
      expect(await scene.vault.get(LEGACY_KEY)).toBe(TOKEN);
      expect(listExtensions(scene.db).map((r) => r.id)).toEqual([EXT]);
    });
  }

  test("installed + bound, stale grant -> accept fails before the prompt naming extension approve", async () => {
    await installedAndApproved();
    makeGrantStale("credentials");
    const id = awaitingRow();
    const seen: MigrationConsentPayload[] = [];
    const err = await thrownBy(() => engine().accept(id, consentThat(true, seen)));
    expect(err?.message).toMatch(/^ERR_EXTENSION_MIGRATION_FAILED: /);
    expect(err?.message).toContain(`\`nimbus extension approve ${EXT}\``);
    expect(err?.message).not.toContain("remove");
    expect(seen).toEqual([]);
    expect(getMigration(scene.db, id)?.state).toBe("failed");
    expect(getConnectorHealth(scene.db, LEGACY).lastError?.endsWith(APPROVE_HINT)).toBe(true);
    expect(listExtensions(scene.db).map((r) => r.id)).toEqual([EXT]);
  });

  test("installed, not bound -> failed without 'remove it'; items untouched", async () => {
    await installedAndApproved();
    seedLegacyItems();
    // Installed from another source (an owner registry with another root): not this entry's binding.
    scene.db.run("UPDATE extension SET source_root_fingerprint = ? WHERE id = ?", [
      "f".repeat(32),
      EXT,
    ]);
    await engine().evaluate();
    const row = onlyRow();
    expect(row.state).toBe("failed");
    expect(row.error).toContain(`${EXT} already installed`);
    expect(row.error).toContain("`nimbus extension list`");
    expect(row.error).not.toContain("remove");
    expect(scene.fetches).toEqual([]);
    expect(scene.resumed).toEqual([]);
    expect(getConnectorHealth(scene.db, LEGACY).state).toBe("paused");
    expect(legacyItemCount()).toBe(2);
    expect(await scene.vault.get(LEGACY_KEY)).toBe(TOKEN);
    expect(listExtensions(scene.db).map((r) => r.id)).toEqual([EXT]);
  });

  test("installed with a manifest that no longer verifies is not bound", async () => {
    await installedAndApproved();
    scene.db.run("UPDATE extension SET manifest_hash = ? WHERE id = ?", ["0".repeat(64), EXT]);
    await engine().evaluate();
    const row = onlyRow();
    expect(row.state).toBe("failed");
    expect(row.error).toContain("`nimbus extension list`");
    expect(scene.fetches).toEqual([]);
  });
});
