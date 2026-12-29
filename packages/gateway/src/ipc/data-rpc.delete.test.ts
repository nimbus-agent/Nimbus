import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { memVault, newIndex } from "../../test/fixtures/data-test-helpers.ts";
import type { ToolExecutor } from "../engine/executor.ts";
import { _addTestKdfProfile } from "../util/argon2-kdf.ts";
import { DataRpcError, dispatchDataRpc } from "./data-rpc.ts";
import { approvingExecutor, emptyCtx, testKdf } from "./testing/data-rpc.test-helpers.ts";

let _restoreTestKdf: () => void;
beforeAll(() => {
  _restoreTestKdf = _addTestKdfProfile({ ...testKdf });
});
afterAll(() => {
  _restoreTestKdf();
});

describe("data.getDeletePreflight", () => {
  test("returns zero counts when index is undefined", async () => {
    const r = await dispatchDataRpc("data.getDeletePreflight", { service: "github" }, emptyCtx());
    expect(r.kind).toBe("hit");
    if (r.kind === "hit") {
      const v = r.value as {
        service: string;
        itemCount: number;
        embeddingCount: number;
        vaultKeyCount: number;
      };
      expect(v.service).toBe("github");
      expect(v.itemCount).toBe(0);
      expect(v.embeddingCount).toBe(0);
      expect(typeof v.vaultKeyCount).toBe("number");
      expect(v.vaultKeyCount).toBeGreaterThan(0);
    }
  });

  test("returns item count from live index", async () => {
    const idx = newIndex();
    idx.rawDb.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, pinned)
       VALUES ('github-1', 'github', 'test', 'ext-1', 't', ?, ?, 0)`,
      [Date.now(), Date.now()],
    );
    const ctx = { ...emptyCtx(), index: idx, vault: memVault() };
    const r = await dispatchDataRpc("data.getDeletePreflight", { service: "github" }, ctx);
    expect(r.kind).toBe("hit");
    if (r.kind === "hit") {
      const v = r.value as {
        service: string;
        itemCount: number;
        embeddingCount: number;
        vaultKeyCount: number;
      };
      expect(v.service).toBe("github");
      expect(v.itemCount).toBe(1);
      expect(v.embeddingCount).toBe(0);
      expect(v.vaultKeyCount).toBeGreaterThan(0);
    }
  });

  test("rejects null params (missing service)", async () => {
    await expect(
      dispatchDataRpc("data.getDeletePreflight", null, emptyCtx()),
    ).rejects.toBeInstanceOf(DataRpcError);
  });

  test("rejects empty service string", async () => {
    await expect(
      dispatchDataRpc("data.getDeletePreflight", { service: "" }, emptyCtx()),
    ).rejects.toBeInstanceOf(DataRpcError);
  });

  test("returns zero vaultKeyCount for unknown service", async () => {
    const r = await dispatchDataRpc(
      "data.getDeletePreflight",
      { service: "unknown_service_xyz" },
      emptyCtx(),
    );
    expect(r.kind).toBe("hit");
    if (r.kind === "hit") {
      const v = r.value as { vaultKeyCount: number };
      expect(v.vaultKeyCount).toBe(0);
    }
  });
});

describe("data.delete non-dryRun branches (lines 135-144)", () => {
  test("data.delete dryRun=false with approvingExecutor performs real delete (line 135 TRUE)", async () => {
    const idx = newIndex();
    idx.rawDb.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, pinned)
       VALUES ('github-del-1', 'github', 'test', 'ext-del', 't', ?, ?, 0)`,
      [Date.now(), Date.now()],
    );
    const out = await dispatchDataRpc(
      "data.delete",
      { service: "github", dryRun: false },
      {
        index: idx,
        vault: memVault(),
        platform: "linux",
        nimbusVersion: "0.1.0",
        kdfParams: testKdf,
        toolExecutor: approvingExecutor(),
      },
    );
    expect(out.kind).toBe("hit");
    if (out.kind === "hit") {
      const v = out.value as { deleted: boolean; preflight: { itemsToDelete: number } };
      expect(v.deleted).toBe(true);
      expect(v.preflight.itemsToDelete).toBe(1);
    }
    // Item must actually be gone
    expect(
      idx.rawDb.query(`SELECT COUNT(*) AS c FROM item WHERE service = 'github'`).get(),
    ).toEqual({ c: 0 });
  });

  test("data.delete non-dryRun without toolExecutor rejects -32603 (line 137 TRUE)", async () => {
    const err = await dispatchDataRpc(
      "data.delete",
      { service: "github", dryRun: false },
      {
        index: newIndex(),
        vault: memVault(),
        platform: "linux",
        nimbusVersion: "0.0.0-test",
        kdfParams: testKdf,
        // no toolExecutor
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DataRpcError);
    expect((err as DataRpcError).rpcCode).toBe(-32603);
    expect((err as DataRpcError).message).toContain("requires a toolExecutor");
  });

  test("data.delete non-dryRun rejected by HITL returns gateResult (line 144 TRUE)", async () => {
    const rejectingExecutor = {
      gate: async () => ({ status: "rejected" as const, reason: "blocked" }),
      execute: async () => ({ status: "rejected" as const, reason: "n/a" }),
    } as unknown as ToolExecutor;
    const r = await dispatchDataRpc(
      "data.delete",
      { service: "github", dryRun: false },
      {
        index: newIndex(),
        vault: memVault(),
        platform: "linux",
        nimbusVersion: "0.0.0-test",
        kdfParams: testKdf,
        toolExecutor: rejectingExecutor,
      },
    );
    expect(r).toEqual({ kind: "hit", value: { status: "rejected", reason: "blocked" } });
  });
});

describe("data.delete names a service Nimbus knows", () => {
  function setup(service: string) {
    const idx = newIndex();
    idx.rawDb.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, pinned)
       VALUES ('i-1', ?, 'test', 'ext-1', 't', 1, 1, 0)`,
      [service],
    );
    const asked: unknown[] = [];
    const toolExecutor = {
      gate: async (action: { payload: unknown }) => {
        asked.push(action.payload);
        return "proceed" as const;
      },
    } as unknown as ToolExecutor;
    const ctx = { ...emptyCtx(), index: idx, vault: memVault(), toolExecutor };
    const left = () => (idx.rawDb.query("SELECT COUNT(*) AS c FROM item").get() as { c: number }).c;
    return { ctx, asked, left };
  }

  for (const dryRun of [true, false]) {
    test(`a name that is no service and has no data is refused, unasked (dryRun ${String(dryRun)})`, async () => {
      const { ctx, asked, left } = setup("jira");
      const err = await dispatchDataRpc("data.delete", { service: "jiraa", dryRun }, ctx).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(DataRpcError);
      expect((err as DataRpcError).rpcCode).toBe(-32602);
      expect((err as DataRpcError).message).toContain('"jiraa"');
      expect(asked).toEqual([]);
      expect(left()).toBe(1);
    });
  }

  test("another spelling of a connector deletes that connector, and the approval names it", async () => {
    const { ctx, asked, left } = setup("google_drive");
    await dispatchDataRpc("data.delete", { service: "Google-Drive", dryRun: false }, ctx);
    expect(asked).toEqual([{ service: "google_drive" }]);
    expect(left()).toBe(0);
  });

  test("a service that is no longer a connector can still be deleted while it has data", async () => {
    const { ctx, left } = setup("google_photos");
    await dispatchDataRpc("data.delete", { service: "google_photos", dryRun: false }, ctx);
    expect(left()).toBe(0);
  });

  test("a connector with nothing stored is not an error", async () => {
    const { ctx } = setup("jira");
    const r = await dispatchDataRpc("data.delete", { service: "filesystem", dryRun: false }, ctx);
    expect(r).toMatchObject({ kind: "hit", value: { deleted: true } });
  });
});

describe("data.getDeletePreflight with live index (lines 202 + 210)", () => {
  test("itemCount is 0 via ?? 0 when service has no items (line 202 nullish arm)", async () => {
    // Insert a github item, but query for gitlab → itemCountByService["gitlab"] is undefined → ?? 0
    const idx = newIndex();
    idx.rawDb.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, pinned)
       VALUES ('github-1', 'github', 'test', 'ext-1', 't', ?, ?, 0)`,
      [Date.now(), Date.now()],
    );
    const ctx = { ...emptyCtx(), index: idx, vault: memVault() };
    const r = await dispatchDataRpc("data.getDeletePreflight", { service: "gitlab" }, ctx);
    expect(r.kind).toBe("hit");
    if (r.kind === "hit") {
      const v = r.value as { itemCount: number; vaultKeyCount: number };
      expect(v.itemCount).toBe(0);
      // gitlab is a known service, so vaultKeyCount > 0
      expect(v.vaultKeyCount).toBeGreaterThan(0);
    }
  });

  test("vaultKeyCount is 0 for unknown service via live index (line 210 null arm)", async () => {
    // normalizeConnectorServiceId("unknown_xyz") returns null → vaultKeyCount = 0
    // Needs a LIVE index so execution reaches line 210 (not the early return at line 196-198).
    const idx = newIndex();
    idx.rawDb.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, pinned)
       VALUES ('github-1', 'github', 'test', 'ext-1', 't', ?, ?, 0)`,
      [Date.now(), Date.now()],
    );
    const ctx = { ...emptyCtx(), index: idx, vault: memVault() };
    const r = await dispatchDataRpc(
      "data.getDeletePreflight",
      { service: "unknown_xyz_service" },
      ctx,
    );
    expect(r.kind).toBe("hit");
    if (r.kind === "hit") {
      const v = r.value as { itemCount: number; vaultKeyCount: number };
      expect(v.itemCount).toBe(0);
      expect(v.vaultKeyCount).toBe(0); // null serviceId → 0
    }
  });
});
