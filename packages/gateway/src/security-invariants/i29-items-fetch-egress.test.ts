import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { egressRows, freshEgressDb } from "../../test/helpers/security-invariants.ts";

describe("I29 — items.fetch over IPC is ledgered, attributed, and fails closed", () => {
  const GITHUB_PR = "https://github.com/acme/widgets/pull/7";

  /**
   * The REAL closure the IPC server is handed (`buildTargetedFetchItem`, i.e. the real
   * `targetedFetch` over the real `recordSyncEgress`), driven through `dispatchItemsRpc` so the
   * `ipc:<kind>` label is the one the IPC path really sends. Only the connector is stubbed: its
   * `fetchOne` snapshots the ledger at the moment it runs.
   */
  async function harness(db: Database) {
    const { buildTargetedFetchItem } = await import("../platform/assemble/http-sidecar-boot.ts");
    const { createMemoryVault } = await import("../testing/bun-test-support.ts");
    const vault = createMemoryVault();
    await vault.set("github.pat", "ghp_x");
    const seen: Array<Array<{ source_type: string; source_id: string | null; method: string }>> =
      [];
    const syncable = {
      serviceId: "github",
      fetchOne: async () => {
        seen.push(
          db
            .query("SELECT source_type, source_id, method FROM egress_ledger ORDER BY id")
            .all() as Array<{ source_type: string; source_id: string | null; method: string }>,
        );
        return { status: "indexed", itemId: "item-github" };
      },
    };
    const scheduler = {
      syncableFor: () => syncable,
      syncContextFor: () => ({ rateLimiter: { tryAcquire: async () => true } }),
    };
    const fetchItem = buildTargetedFetchItem({
      db,
      vault,
      syncScheduler: scheduler as never,
      logger: { warn: () => undefined },
    });
    return { fetchItem, seen };
  }

  test("a CLI items.fetch appends one sync row with source_id ipc:cli BEFORE fetchOne runs", async () => {
    const { dispatchItemsRpc } = await import("../ipc/items-rpc.ts");
    const db = freshEgressDb();
    const { fetchItem, seen } = await harness(db);
    const out = await dispatchItemsRpc(
      "items.fetch",
      { url: GITHUB_PR },
      { db, fetchItem },
      { kind: "cli" },
    );
    expect(out).toEqual({ kind: "hit", value: { status: "indexed", itemId: "item-github" } });
    // Exactly one row existed when the connector was called, and it named the IPC caller.
    expect(seen).toEqual([[{ source_type: "sync", source_id: "ipc:cli", method: "items.fetch" }]]);
    db.close();
  });

  test("an appender that throws aborts the IPC fetch and fetchOne never runs", async () => {
    const { dispatchItemsRpc } = await import("../ipc/items-rpc.ts");
    const db = freshEgressDb();
    db.run(
      "CREATE TRIGGER refuse_egress BEFORE INSERT ON egress_ledger BEGIN SELECT RAISE(ABORT, 'append refused'); END",
    );
    const { fetchItem, seen } = await harness(db);
    await expect(
      dispatchItemsRpc("items.fetch", { url: GITHUB_PR }, { db, fetchItem }, { kind: "cli" }),
    ).rejects.toThrow();
    expect(seen).toEqual([]);
    expect(egressRows(db)).toEqual([]);
    db.close();
  });
});

describe("I29 — the ipc: source_id prefix cannot be minted as a clipper label", () => {
  // `ipc:<kind>` is how an IPC fetch is attributed in the ledger, so neither mint path may hand an
  // HTTP token a label in that namespace: `addApiToken` and `clip.pair`.
  function fakeVault() {
    const store = new Map<string, string>();
    return {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => void store.set(k, v),
      delete: async (k: string) => void store.delete(k),
      listKeys: async () => [...store.keys()],
    };
  }

  test("addApiToken refuses ipc:cli and stores nothing", async () => {
    const { addApiToken, loadApiTokens } = await import("../clips/clip-token-store.ts");
    const vault = fakeVault();
    await expect(addApiToken(vault, "ipc:cli", "tok", ["clip"])).rejects.toThrow(/ipc:/);
    expect(await loadApiTokens(vault)).toEqual({});
  });

  test("clip.pair refuses ipc:ui and opens no pairing window", async () => {
    const { PairingWindowController } = await import("../clips/pairing-window.ts");
    const { dispatchClipRpc } = await import("../ipc/clip-rpc.ts");
    const pairing = new PairingWindowController({ nowMs: () => 1000, genCode: () => "654321" });
    await expect(
      dispatchClipRpc(
        "clip.pair",
        { label: "ipc:ui" },
        { pairing, vault: fakeVault(), briefsEnabled: false },
      ),
    ).rejects.toThrow(/ipc:/);
    expect(pairing.isOpen()).toBe(false);
  });
});
