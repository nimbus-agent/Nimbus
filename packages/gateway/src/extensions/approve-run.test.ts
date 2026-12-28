import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { approveExtensionRun } from "./approve-run.ts";
import type { ExtensionRunGrantEnv } from "./extension-run-grants.ts";
import { getRunGrant, listRunGrants } from "./run-grant-store.ts";
import { type Asked, gateThat, setupApproveRunTests } from "./testing/approve-run.test-helpers.ts";
import { computeExtensionTreeDigest } from "./tree-digest.ts";

const { setup } = setupApproveRunTests();

describe("approveExtensionRun", () => {
  test("[extensions] runtime = false refuses ERR_EXTENSION_RUNTIME_DISABLED before the gate", async () => {
    const { db, env } = await setup();
    const seen: Asked[] = [];
    await expect(
      approveExtensionRun("com.example.run", {
        db,
        env,
        gate: gateThat(true, seen),
        runtimeEnabled: false,
        now: () => 1,
      }),
    ).rejects.toThrow(/ERR_EXTENSION_RUNTIME_DISABLED/);
    expect(seen).toHaveLength(0);
    expect(listRunGrants(db)).toEqual([]);
  });

  test("asks once as extension.run over the resolved grants, then stores exactly that", async () => {
    const s = await setup({
      id: "com.example.perm",
      manifest: (root) => ({
        permissions: {
          network: ["API.example.com"],
          filesystem: { read: [join(root, "outside")], write: [] },
        },
      }),
    });
    const outside = join(s.root, "outside");
    const seen: Asked[] = [];
    const out = await approveExtensionRun("com.example.perm", {
      db: s.db,
      env: s.env,
      gate: gateThat(true, seen),
      runtimeEnabled: true,
      now: () => 42,
    });
    expect(seen.map((a) => a.type)).toEqual(["extension.run"]);
    const p = seen[0]?.payload ?? {};
    expect(p["serviceId"]).toBe("ext_com_example_perm");
    expect(p["publisher"]).toBe("unsigned");
    expect(p["network"]).toEqual(["api.example.com"]);
    expect(p["read"]).toEqual([outside]);
    expect(p["runtimeRead"]).toEqual([...s.env.runtimeReadPaths]);
    expect(p["runtimeRead"]).not.toContain(s.installPath);
    expect(p["runsFrom"]).toBe(
      `a verified per-spawn copy of ${s.installPath}, in the extension's own writable working directory`,
    );
    // No field name the consent redactor would hide (any name containing "key").
    expect(Object.keys(p).filter((k) => /key/i.test(k))).toEqual([]);
    expect(p["modelAccess"]).toBe(false);
    expect(out).toMatchObject({ serviceId: "ext_com_example_perm", changed: true });
    expect(getRunGrant(s.db, "com.example.perm")).toEqual({
      extension_id: "com.example.perm",
      service_id: "ext_com_example_perm",
      version: "1.0.0",
      tree_digest: computeExtensionTreeDigest(s.installPath),
      permissions_json: JSON.stringify({
        network: ["api.example.com"],
        read: [outside],
        write: [],
      }),
      model_access: 0,
      approved_at: 42,
      credentials_json: "{}",
      trust_ack_json: "[]",
    });
  });

  test("a denial stores nothing", async () => {
    const { db, env } = await setup();
    await expect(
      approveExtensionRun("com.example.run", {
        db,
        env,
        gate: gateThat(false, []),
        runtimeEnabled: true,
        now: () => 1,
      }),
    ).rejects.toThrow(/ERR_EXTENSION_RUN_NOT_APPROVED/);
    expect(listRunGrants(db)).toEqual([]);
  });

  test("an unchanged re-approval answers without prompting", async () => {
    const { db, env } = await setup();
    await approveExtensionRun("com.example.run", {
      db,
      env,
      gate: gateThat(true, []),
      runtimeEnabled: true,
      now: () => 1,
    });
    const seen: Asked[] = [];
    const out = await approveExtensionRun("com.example.run", {
      db,
      env,
      gate: gateThat(true, seen),
      runtimeEnabled: true,
      now: () => 2,
    });
    expect(out.changed).toBe(false);
    expect(seen).toEqual([]);
    expect(getRunGrant(db, "com.example.run")?.approved_at).toBe(1);
  });

  const approveWith = (
    s: { db: Database; env: ExtensionRunGrantEnv },
    seen: Asked[],
    modelAccess?: boolean,
  ) =>
    approveExtensionRun("com.example.run", {
      db: s.db,
      env: s.env,
      gate: gateThat(true, seen),
      runtimeEnabled: true,
      now: () => 1,
      ...(modelAccess === undefined ? {} : { modelAccess }),
    });

  test("--model writes model_access = 1 and the prompt shows modelAccess: true", async () => {
    const s = await setup();
    const seen: Asked[] = [];
    const out = await approveWith(s, seen, true);
    expect(seen[0]?.payload["modelAccess"]).toBe(true);
    expect(out.modelAccess).toBe(true);
    expect(getRunGrant(s.db, "com.example.run")?.model_access).toBe(1);
  });

  test("no flag writes model_access = 0", async () => {
    const s = await setup();
    const out = await approveWith(s, []);
    expect(out.modelAccess).toBe(false);
    expect(getRunGrant(s.db, "com.example.run")?.model_access).toBe(0);
  });

  test("a change only in model access prompts and writes (not short-circuited)", async () => {
    const s = await setup();
    const seen: Asked[] = [];
    await approveWith(s, seen);
    const on = await approveWith(s, seen, true);
    expect(seen).toHaveLength(2);
    expect(on.changed).toBe(true);
    expect(getRunGrant(s.db, "com.example.run")?.model_access).toBe(1);
    const off = await approveWith(s, seen);
    expect(seen).toHaveLength(3);
    expect(off.changed).toBe(true);
    expect(getRunGrant(s.db, "com.example.run")?.model_access).toBe(0);
  });

  test("an identical re-approval including model access short-circuits", async () => {
    const s = await setup();
    const seen: Asked[] = [];
    await approveWith(s, seen, true);
    const again = await approveWith(s, seen, true);
    expect(seen).toHaveLength(1);
    expect(again.changed).toBe(false);
    expect(again.modelAccess).toBe(true);
  });
});
