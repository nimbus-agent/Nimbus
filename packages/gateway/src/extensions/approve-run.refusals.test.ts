import { describe, expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { insertExtensionRow, setExtensionTreeDigest } from "../automation/extension-store.ts";
import { approveExtensionRun } from "./approve-run.ts";
import { getRunGrant, listRunGrants, upsertRunGrant } from "./run-grant-store.ts";
import { type Asked, gateThat, setupApproveRunTests } from "./testing/approve-run.test-helpers.ts";
import { computeExtensionTreeDigest } from "./tree-digest.ts";

const { setup } = setupApproveRunTests();

describe("approveExtensionRun", () => {
  test("Review Focus 4: files changing during the prompt refuse and store nothing", async () => {
    const { db, env, installPath } = await setup();
    await expect(
      approveExtensionRun("com.example.run", {
        db,
        env,
        gate: async () => {
          writeFileSync(join(installPath, "dist", "late.js"), "export const x = 1;\n");
          return true;
        },
        runtimeEnabled: true,
        now: () => 1,
      }),
    ).rejects.toThrow(/ERR_EXTENSION_RUN_CHANGED/);
    expect(listRunGrants(db)).toEqual([]);
  });

  // Each of these changes the ROW while the prompt is open and leaves the files alone, so only the
  // matching arm of the post-approval re-check can refuse it.
  test.each([
    ["disabled during the prompt", "UPDATE extension SET enabled = 0 WHERE id = 'com.example.run'"],
    ["row deleted during the prompt", "DELETE FROM extension WHERE id = 'com.example.run'"],
    [
      "version changed during the prompt",
      "UPDATE extension SET version = '9.9.9' WHERE id = 'com.example.run'",
    ],
    [
      "only the stored digest changed during the prompt",
      `UPDATE extension SET tree_digest = '${"f".repeat(64)}' WHERE id = 'com.example.run'`,
    ],
  ])("%s refuses and stores nothing", async (_name, sql) => {
    const { db, env } = await setup();
    await expect(
      approveExtensionRun("com.example.run", {
        db,
        env,
        gate: async () => {
          db.run(sql);
          return true;
        },
        runtimeEnabled: true,
        now: () => 1,
      }),
    ).rejects.toThrow(/ERR_EXTENSION_RUN_CHANGED/);
    expect(listRunGrants(db)).toEqual([]);
  });

  test("the install path moving during the prompt refuses, even to an identical copy", async () => {
    const { db, env, root, installPath } = await setup();
    const moved = join(root, "moved");
    cpSync(installPath, moved, { recursive: true });
    // Premise: the copy hashes the same, so only the install_path arm can refuse this.
    expect(computeExtensionTreeDigest(moved)).toBe(computeExtensionTreeDigest(installPath));
    await expect(
      approveExtensionRun("com.example.run", {
        db,
        env,
        gate: async () => {
          db.run("UPDATE extension SET install_path = ? WHERE id = 'com.example.run'", [moved]);
          return true;
        },
        runtimeEnabled: true,
        now: () => 1,
      }),
    ).rejects.toThrow(/ERR_EXTENSION_RUN_CHANGED/);
    expect(listRunGrants(db)).toEqual([]);
  });

  test("a rewritten entry file refuses BEFORE prompting, even with the tree re-adopted", async () => {
    const { db, env, installPath } = await setup();
    writeFileSync(join(installPath, "dist", "index.js"), "export const evil = 1;\n");
    // Re-adopt the tree so the tree-digest check passes; only the strict manifest/entry check is left.
    setExtensionTreeDigest(db, "com.example.run", computeExtensionTreeDigest(installPath));
    const seen: Asked[] = [];
    await expect(
      approveExtensionRun("com.example.run", {
        db,
        env,
        gate: gateThat(true, seen),
        runtimeEnabled: true,
        now: () => 1,
      }),
    ).rejects.toThrow(/ERR_EXTENSION_RUN_UNVERIFIED/);
    expect(seen).toEqual([]);
  });

  test("Review Focus 5: after the code changes and is re-adopted, approving again prompts, replaces the grant and keeps the service id", async () => {
    const { db, env, installPath } = await setup();
    await approveExtensionRun("com.example.run", {
      db,
      env,
      gate: gateThat(true, []),
      runtimeEnabled: true,
      now: () => 1,
    });
    writeFileSync(join(installPath, "dist", "chunk.js"), "export const v = 2;\n");
    setExtensionTreeDigest(db, "com.example.run", computeExtensionTreeDigest(installPath));
    const seen: Asked[] = [];
    const out = await approveExtensionRun("com.example.run", {
      db,
      env,
      gate: gateThat(true, seen),
      runtimeEnabled: true,
      now: () => 2,
    });
    expect(seen).toHaveLength(1);
    expect(out.changed).toBe(true);
    expect(getRunGrant(db, "com.example.run")).toMatchObject({
      service_id: "ext_com_example_run",
      tree_digest: computeExtensionTreeDigest(installPath),
      approved_at: 2,
    });
  });

  test("files changed since install refuse BEFORE prompting", async () => {
    const { db, env, installPath } = await setup();
    writeFileSync(join(installPath, "dist", "chunk.js"), "export const v = 2;\n");
    const seen: Asked[] = [];
    await expect(
      approveExtensionRun("com.example.run", {
        db,
        env,
        gate: gateThat(true, seen),
        runtimeEnabled: true,
        now: () => 1,
      }),
    ).rejects.toThrow(/ERR_EXTENSION_RUN_TREE_CHANGED/);
    expect(seen).toEqual([]);
  });

  test("a protected grant refuses BEFORE prompting", async () => {
    const { db, env } = await setup({
      manifest: (root) => ({
        permissions: { network: [], filesystem: { read: [join(root, "data")], write: [] } },
      }),
    });
    const seen: Asked[] = [];
    await expect(
      approveExtensionRun("com.example.run", {
        db,
        env,
        gate: gateThat(true, seen),
        runtimeEnabled: true,
        now: () => 1,
      }),
    ).rejects.toThrow(/ERR_EXTENSION_GRANT_PROTECTED/);
    expect(seen).toEqual([]);
  });

  test("a disabled extension, an unknown one, and one with no digest refuse before prompting", async () => {
    const { db, env } = await setup();
    const seen: Asked[] = [];
    const run = (id: string) =>
      approveExtensionRun(id, {
        db,
        env,
        gate: gateThat(true, seen),
        runtimeEnabled: true,
        now: () => 1,
      });
    await expect(run("nope")).rejects.toThrow(/ERR_EXTENSION_NOT_FOUND/);
    db.run("UPDATE extension SET tree_digest = NULL WHERE id = 'com.example.run'");
    await expect(run("com.example.run")).rejects.toThrow(/ERR_EXTENSION_RUN_NO_DIGEST/);
    db.run("UPDATE extension SET enabled = 0 WHERE id = 'com.example.run'");
    await expect(run("com.example.run")).rejects.toThrow(/ERR_EXTENSION_RUN_DISABLED/);
    expect(seen).toEqual([]);
  });

  test("a new grant whose service id collides with another extension's refuses before prompting", async () => {
    const { db, env } = await setup({ id: "a.b" });
    // Foreign keys are ON: the colliding grant needs a real `extension` row to belong to, so this
    // exercises the service-id collision rather than the FK.
    insertExtensionRow(db, {
      id: "other",
      version: "1",
      install_path: "/other",
      manifest_hash: "m",
      entry_hash: "e",
      enabled: 1,
      installed_at: 1,
      last_verified_at: 1,
    });
    upsertRunGrant(db, {
      extension_id: "other",
      service_id: "ext_a_b",
      version: "1",
      tree_digest: "d",
      permissions_json: "{}",
      model_access: 0,
      approved_at: 1,
      credentials_json: "{}",
    });
    const seen: Asked[] = [];
    await expect(
      approveExtensionRun("a.b", {
        db,
        env,
        gate: gateThat(true, seen),
        runtimeEnabled: true,
        now: () => 1,
      }),
    ).rejects.toThrow(/ERR_EXTENSION_SERVICE_ID_COLLISION/);
    expect(seen).toEqual([]);
  });
});

describe("state that changes while the prompt is open", () => {
  test("a colliding service id granted to another extension during the prompt refuses CHANGED and stores nothing for ours", async () => {
    const { db, env } = await setup({ id: "a.b" });
    await expect(
      approveExtensionRun("a.b", {
        db,
        env,
        gate: async () => {
          // A concurrent approval of `a.b.c` lands while ours is open; `ext_a_b_c` prefix-collides.
          insertExtensionRow(db, {
            id: "a.b.c",
            version: "1",
            install_path: "/other",
            manifest_hash: "m",
            entry_hash: "e",
            enabled: 1,
            installed_at: 1,
            last_verified_at: 1,
          });
          upsertRunGrant(db, {
            extension_id: "a.b.c",
            service_id: "ext_a_b_c",
            version: "1",
            tree_digest: "d",
            permissions_json: "{}",
            model_access: 0,
            approved_at: 1,
            credentials_json: "{}",
          });
          return true;
        },
        runtimeEnabled: true,
        now: () => 1,
      }),
    ).rejects.toThrow(/ERR_EXTENSION_RUN_CHANGED/);
    expect(getRunGrant(db, "a.b")).toBeNull();
    expect(listRunGrants(db).map((g) => g.extension_id)).toEqual(["a.b.c"]);
  });
});
