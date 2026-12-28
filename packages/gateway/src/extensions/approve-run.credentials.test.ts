import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactAuditPayload } from "../audit/format-audit-payload.ts";
import { listExtensions } from "../automation/extension-store.ts";
import { redactPayloadForConsentDisplay } from "../engine/executor.ts";
import { approveExtensionRun, currentRunCredentials, readVerifiedManifest } from "./approve-run.ts";
import type { ContinuityEntry } from "./continuity/continuity-table.ts";
import { serializeRunCredentials } from "./extension-credentials.ts";
import { deleteRunGrant, getRunGrant } from "./run-grant-store.ts";
import { type Asked, gateThat, setupApproveRunTests } from "./testing/approve-run.test-helpers.ts";

const { setup } = setupApproveRunTests();

describe("credentials", () => {
  const credManifest =
    (extra: Record<string, unknown> = {}) =>
    () => ({
      credentials: { token: { env: "X_TOKEN" } },
      ...extra,
    });

  test("consent payload lists credential names and never a vault key", async () => {
    const s = await setup({ id: "com.example.cred", manifest: credManifest() });
    const seen: Asked[] = [];
    await approveExtensionRun("com.example.cred", {
      db: s.db,
      env: s.env,
      gate: gateThat(true, seen),
      runtimeEnabled: true,
      now: () => 1,
    });
    const p = seen[0]?.payload ?? {};
    expect(p["vaultEnv"]).toEqual([{ name: "token", env: "X_TOKEN" }]);
    const shown = JSON.stringify(p);
    expect(shown).not.toContain("ext.ext_com_example_cred.token");
    expect(shown).not.toContain("vaultKey");
    // It survives both redactors (a field NAMED "credentials" would be hidden by both).
    expect(JSON.stringify(redactPayloadForConsentDisplay(p))).toContain("X_TOKEN");
    expect(redactAuditPayload(p, 4096)).toContain("X_TOKEN");
    // No sync block, no sync sentence; not bound, so no reused connector.
    expect(p["sync"]).toBeUndefined();
    expect(p["reusesConnector"]).toBeUndefined();
  });

  test("grant row stores credentials_json (unbound: the extension's own key)", async () => {
    const s = await setup({ id: "com.example.cred", manifest: credManifest() });
    await approveExtensionRun("com.example.cred", {
      db: s.db,
      env: s.env,
      gate: gateThat(true, []),
      runtimeEnabled: true,
      now: () => 1,
    });
    expect(getRunGrant(s.db, "com.example.cred")?.credentials_json).toBe(
      '{"token":{"env":"X_TOKEN","vaultKey":"ext.ext_com_example_cred.token"}}',
    );
  });

  test("a continuity binding stores the legacy vault key; a fingerprint mismatch does not bind", async () => {
    const s = await setup({ id: "com.example.cred", manifest: credManifest(), signed: true });
    s.db.run("UPDATE extension SET source_root_fingerprint = 'root-fp' WHERE id = ?", [
      "com.example.cred",
    ]);
    const entry: ContinuityEntry = {
      legacyServiceId: "readwise",
      extensionId: "com.example.cred",
      publisherKey: s.publisherKey ?? "",
      sourceRootFingerprint: "root-fp",
      credentials: { token: "readwise.token" },
      expectedPermissions: { network: [], read: [], write: [] },
      itemTypes: [],
    };
    const seen: Asked[] = [];
    await approveExtensionRun("com.example.cred", {
      db: s.db,
      env: s.env,
      gate: gateThat(true, seen),
      runtimeEnabled: true,
      now: () => 1,
      continuityTable: [entry],
    });
    expect(getRunGrant(s.db, "com.example.cred")?.credentials_json).toBe(
      '{"token":{"env":"X_TOKEN","vaultKey":"readwise.token"}}',
    );
    const bound = seen[0]?.payload ?? {};
    expect(JSON.stringify(bound)).not.toContain("readwise.token");
    // The owner is told the extension reuses the legacy connector's credential, and the disclosure
    // survives both redactors while naming no Vault key.
    expect(bound["reusesConnector"]).toBe("readwise");
    expect(redactPayloadForConsentDisplay(bound)).toMatchObject({ reusesConnector: "readwise" });
    expect(JSON.parse(redactAuditPayload(bound, 4096))).toMatchObject({
      reusesConnector: "readwise",
    });

    s.db.run("UPDATE extension SET source_root_fingerprint = 'other' WHERE id = ?", [
      "com.example.cred",
    ]);
    await approveExtensionRun("com.example.cred", {
      db: s.db,
      env: s.env,
      gate: gateThat(true, seen),
      runtimeEnabled: true,
      now: () => 2,
      continuityTable: [entry],
    });
    // The resolved credentials changed, so the owner is asked again — with no reuse disclosure.
    expect(seen).toHaveLength(2);
    expect(seen[1]?.payload["reusesConnector"]).toBeUndefined();
    expect(getRunGrant(s.db, "com.example.cred")?.credentials_json).toBe(
      '{"token":{"env":"X_TOKEN","vaultKey":"ext.ext_com_example_cred.token"}}',
    );
  });

  test("a sync block adds the local-index sentence", async () => {
    const s = await setup({
      id: "com.example.sync",
      manifest: credManifest({
        sync: { contract: "1", intervalSeconds: 3600, itemTypes: ["highlight"] },
      }),
    });
    const seen: Asked[] = [];
    await approveExtensionRun("com.example.sync", {
      db: s.db,
      env: s.env,
      gate: gateThat(true, seen),
      runtimeEnabled: true,
      now: () => 1,
    });
    expect(seen[0]?.payload["sync"]).toBe(
      "this extension syncs into your local index (item types: highlight)",
    );
  });

  test("an unchanged re-approval with credentials short-circuits", async () => {
    const s = await setup({ id: "com.example.cred", manifest: credManifest() });
    const seen: Asked[] = [];
    const approve = () =>
      approveExtensionRun("com.example.cred", {
        db: s.db,
        env: s.env,
        gate: gateThat(true, seen),
        runtimeEnabled: true,
        now: () => 1,
      });
    await approve();
    expect((await approve()).changed).toBe(false);
    expect(seen).toHaveLength(1);
  });
});

describe("readVerifiedManifest", () => {
  // `verifyOneExtensionStrict` already refuses a manifest whose bytes differ from the row's
  // `manifest_hash`, and it runs first — so through `approveExtensionRun` this check is unreachable
  // except in the window between the two reads. It is proven here, directly.
  test("refuses a manifest whose bytes differ from the row's manifest_hash", async () => {
    const { db } = await setup();
    const row = listExtensions(db).find((r) => r.id === "com.example.run");
    if (row === undefined) throw new Error("premise: the extension row exists");
    expect(readVerifiedManifest(row).id).toBe("com.example.run");
    expect(() => readVerifiedManifest({ ...row, manifest_hash: "0".repeat(64) })).toThrow(
      /ERR_EXTENSION_RUN_UNVERIFIED/,
    );
  });

  test("refuses when the manifest is rewritten after install", async () => {
    const { db, installPath } = await setup();
    const row = listExtensions(db).find((r) => r.id === "com.example.run");
    if (row === undefined) throw new Error("premise: the extension row exists");
    writeFileSync(
      join(installPath, "nimbus.extension.json"),
      JSON.stringify({ id: "com.example.run", version: "1.0.0", entry: "dist/index.js", x: 1 }),
    );
    expect(() => readVerifiedManifest(row)).toThrow(/ERR_EXTENSION_RUN_UNVERIFIED/);
  });
});

describe("currentRunCredentials", () => {
  async function boundSetup(): Promise<{
    s: Awaited<ReturnType<typeof setup>>;
    entry: ContinuityEntry;
  }> {
    const s = await setup({
      id: "com.example.cred",
      manifest: () => ({ credentials: { token: { env: "X_TOKEN" } } }),
      signed: true,
    });
    s.db.run("UPDATE extension SET source_root_fingerprint = 'root-fp' WHERE id = ?", [
      "com.example.cred",
    ]);
    const entry: ContinuityEntry = {
      legacyServiceId: "readwise",
      extensionId: "com.example.cred",
      publisherKey: s.publisherKey ?? "",
      sourceRootFingerprint: "root-fp",
      credentials: { token: "readwise.token" },
      expectedPermissions: { network: [], read: [], write: [] },
      itemTypes: [],
    };
    await approveExtensionRun("com.example.cred", {
      db: s.db,
      env: s.env,
      gate: gateThat(true, []),
      runtimeEnabled: true,
      now: () => 1,
      continuityTable: [entry],
    });
    return { s, entry };
  }

  test("re-derives exactly what the approval stored, with the binding it came from", async () => {
    const { s, entry } = await boundSetup();
    const live = currentRunCredentials(s.db, "com.example.cred", [entry]);
    expect(live?.binding).toBe(entry);
    expect(live === undefined ? undefined : serializeRunCredentials(live.credentials)).toBe(
      getRunGrant(s.db, "com.example.cred")?.credentials_json,
    );
  });

  test("a row whose source no longer matches resolves unbound", async () => {
    const { s, entry } = await boundSetup();
    s.db.run("UPDATE extension SET source_root_fingerprint = 'other' WHERE id = ?", [
      "com.example.cred",
    ]);
    const live = currentRunCredentials(s.db, "com.example.cred", [entry]);
    expect(live?.binding).toBeUndefined();
    expect(live?.credentials["token"]?.vaultKey).toBe("ext.ext_com_example_cred.token");
  });

  // One case per guard, each from an otherwise-valid setup, so dropping any one guard fails its own.
  // The grant table's foreign key means a grant cannot outlive its row, so "no row" is an id that
  // was never installed, beside a valid bound install.
  test("undefined for an extension that is not installed", async () => {
    const { s, entry } = await boundSetup();
    expect(currentRunCredentials(s.db, "com.example.absent", [entry])).toBeUndefined();
  });

  test("undefined for an installed row with no run grant", async () => {
    const { s, entry } = await boundSetup();
    deleteRunGrant(s.db, "com.example.cred");
    expect(currentRunCredentials(s.db, "com.example.cred", [entry])).toBeUndefined();
  });

  test("undefined when the installed manifest no longer verifies", async () => {
    const { s, entry } = await boundSetup();
    writeFileSync(join(s.installPath, "nimbus.extension.json"), JSON.stringify({ x: 1 }));
    expect(currentRunCredentials(s.db, "com.example.cred", [entry])).toBeUndefined();
  });
});
