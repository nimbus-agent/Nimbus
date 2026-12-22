import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { publisherKeyFingerprint, signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { listExtensions } from "../automation/extension-store.ts";
import {
  approveExtensionRun,
  approveMigratedExtensionRun,
  revokeExtensionRun,
} from "./approve-run.ts";
import type { ContinuityEntry } from "./continuity/continuity-table.ts";
import { recordMigrationPrepared } from "./migration/migration-store.ts";
import { getRunGrant, listRunGrants } from "./run-grant-store.ts";
import { gateThat, setupApproveRunTests } from "./testing/approve-run.test-helpers.ts";
import { recordTrustStatements } from "./trust/trust-store.ts";
import { encodeBase64 } from "./verify-signature.ts";

const { setup } = setupApproveRunTests();

describe("revokeExtensionRun", () => {
  test("deletes the grant and stops the client; a second revoke is a no-op", async () => {
    const { db, env } = await setup();
    await approveExtensionRun("com.example.run", {
      db,
      env,
      gate: gateThat(true, []),
      runtimeEnabled: true,
      now: () => 1,
    });
    const stopped: string[] = [];
    const stop = async (id: string): Promise<void> => {
      stopped.push(id);
    };
    expect(await revokeExtensionRun(db, "com.example.run", stop)).toEqual({
      id: "com.example.run",
      revoked: true,
    });
    expect(await revokeExtensionRun(db, "com.example.run", stop)).toEqual({
      id: "com.example.run",
      revoked: false,
    });
    expect(stopped).toEqual(["com.example.run"]);
    expect(listExtensions(db).map((r) => r.id)).toEqual(["com.example.run"]);
  });

  test("an unknown extension is refused", async () => {
    const { db } = await setup();
    await expect(revokeExtensionRun(db, "nope")).rejects.toThrow(/ERR_EXTENSION_NOT_FOUND/);
  });

  test("a stop failure does not fail the revoke", async () => {
    const { db, env } = await setup();
    await approveExtensionRun("com.example.run", {
      db,
      env,
      gate: gateThat(true, []),
      runtimeEnabled: true,
      now: () => 1,
    });
    const out = await revokeExtensionRun(db, "com.example.run", async () => {
      throw new Error("boom");
    });
    expect(out.revoked).toBe(true);
  });
});

describe("approveMigratedExtensionRun", () => {
  const MIG_ID = "com.example.mig";

  /** A signed, bound extension with credentials, plus its continuity entry. */
  async function migrated(): Promise<{
    s: Awaited<ReturnType<typeof setup>>;
    entry: ContinuityEntry;
    digest: string;
  }> {
    const s = await setup({
      id: MIG_ID,
      signed: true,
      manifest: () => ({ credentials: { token: { env: "FIXTURE_TOKEN" } } }),
    });
    s.db.run("UPDATE extension SET source_root_fingerprint = 'root-fp' WHERE id = ?", [MIG_ID]);
    const entry: ContinuityEntry = {
      legacyServiceId: "fixture_reader",
      extensionId: MIG_ID,
      publisherKey: s.publisherKey ?? "",
      sourceRootFingerprint: "root-fp",
      credentials: { token: "fixture.token" },
      expectedPermissions: { network: [], read: [], write: [] },
      itemTypes: [],
    };
    const digest = listExtensions(s.db).find((r) => r.id === MIG_ID)?.tree_digest ?? "";
    return { s, entry, digest };
  }

  function pending(db: Database, digest: string, extensionId = MIG_ID): void {
    recordMigrationPrepared(
      db,
      {
        id: "mig-1",
        legacyServiceId: "fixture_reader",
        extensionId,
        version: "1.0.0",
        treeDigest: digest,
        stagePath: "/stage",
      },
      1,
    );
  }

  test("with a pending migration it grants the LEGACY vault key, without a prompt, model access off", async () => {
    const { s, entry, digest } = await migrated();
    pending(s.db, digest);
    const out = await approveMigratedExtensionRun(
      { db: s.db, env: s.env, runtimeEnabled: true, now: () => 7, continuityTable: [entry] },
      MIG_ID,
    );
    expect(out.changed).toBe(true);
    expect(out.modelAccess).toBe(false);
    const grant = getRunGrant(s.db, MIG_ID);
    expect(grant?.credentials_json).toBe(
      '{"token":{"env":"FIXTURE_TOKEN","vaultKey":"fixture.token"}}',
    );
    expect(grant?.model_access).toBe(0);
    expect(grant?.tree_digest).toBe(digest);
  });

  test("a blocked extension is never migrated (I48): refused before anything is granted", async () => {
    const { s, entry, digest } = await migrated();
    pending(s.db, digest);
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 31);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const stmt = await signTrustStatement(
      {
        kind: "key.revoke",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: nimbusKey,
        publisherId: "test-pub",
        keyFingerprint: publisherKeyFingerprint(s.publisherKey ?? ""),
        reason: "leaked",
      },
      seed,
    );
    recordTrustStatements(s.db, [stmt], { kind: "feed", nimbusRootKey: nimbusKey }, 1);
    await expect(
      approveMigratedExtensionRun(
        { db: s.db, env: s.env, runtimeEnabled: true, now: () => 7, continuityTable: [entry] },
        MIG_ID,
      ),
    ).rejects.toThrow("ERR_EXTENSION_KEY_REVOKED");
    expect(getRunGrant(s.db, MIG_ID)).toBeNull();
  });

  test("no pending migration refuses ERR_EXTENSION_RUN_NOT_MIGRATED and grants nothing", async () => {
    const { s, entry } = await migrated();
    await expect(
      approveMigratedExtensionRun(
        { db: s.db, env: s.env, runtimeEnabled: true, now: () => 7, continuityTable: [entry] },
        MIG_ID,
      ),
    ).rejects.toThrow(/ERR_EXTENSION_RUN_NOT_MIGRATED/);
    expect(listRunGrants(s.db)).toEqual([]);
  });

  test("a pending migration for a DIFFERENT tree refuses", async () => {
    const { s, entry } = await migrated();
    pending(s.db, "0".repeat(64));
    await expect(
      approveMigratedExtensionRun(
        { db: s.db, env: s.env, runtimeEnabled: true, now: () => 7, continuityTable: [entry] },
        MIG_ID,
      ),
    ).rejects.toThrow(/ERR_EXTENSION_RUN_NOT_MIGRATED/);
    expect(listRunGrants(s.db)).toEqual([]);
  });

  test("an extension the continuity table does not bind refuses (no extension-keyspace fallback)", async () => {
    const { s, digest } = await migrated();
    pending(s.db, digest);
    await expect(
      approveMigratedExtensionRun(
        { db: s.db, env: s.env, runtimeEnabled: true, now: () => 7, continuityTable: [] },
        MIG_ID,
      ),
    ).rejects.toThrow(/ERR_EXTENSION_RUN_NOT_MIGRATED/);
    expect(listRunGrants(s.db)).toEqual([]);
  });

  test("the runtime switch still refuses first", async () => {
    const { s, entry, digest } = await migrated();
    pending(s.db, digest);
    await expect(
      approveMigratedExtensionRun(
        { db: s.db, env: s.env, runtimeEnabled: false, now: () => 7, continuityTable: [entry] },
        MIG_ID,
      ),
    ).rejects.toThrow(/ERR_EXTENSION_RUNTIME_DISABLED/);
  });
});
