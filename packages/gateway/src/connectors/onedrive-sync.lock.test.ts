import { afterEach, describe, expect, test } from "bun:test";
import pino from "pino";
import { openLockFixture } from "../../test/helpers/lock-fixture.ts";
import { upsertGraphEntity } from "../graph/relationship-graph.ts";
import { itemPrimaryKey, upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { registerGlobalFetchRestore } from "../testing/bun-test-support.ts";
import { createMockVault } from "../vault/mock.ts";
import { createOneDriveSyncable } from "./onedrive-sync.ts";

const DELETED = 300;
const RUNS = 10;

describe("a OneDrive page of deletions while the embedding worker writes", () => {
  registerGlobalFetchRestore(afterEach);

  test("never fails with a locked database", async () => {
    const f = await openLockFixture((db) => LocalIndex.ensureSchema(db));
    const value = [
      ...["a", "b"].map((id) => ({
        id,
        name: id,
        folder: {},
        webUrl: `https://example.com/${id}`,
      })),
      ...Array.from({ length: DELETED }, (_, i) => ({
        id: `gone-${String(i)}`,
        deleted: { state: "deleted" },
      })),
    ];
    globalThis.fetch = (async () =>
      Response.json({
        value,
        "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=done",
      })) as unknown as typeof fetch;
    const ctx = {
      ...buildSyncCapabilities({ vault: createMockVault(), db: f.db, depth: "full" }, "onedrive"),
      accessToken: async () => "test-token",
      logger: pino({ level: "silent" }),
      rateLimiter: new ProviderRateLimiter(),
      depth: "full",
    } as SyncContext;
    const syncable = createOneDriveSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    const seed = f.db.transaction(() => {
      for (let i = 0; i < DELETED; i += 1) {
        upsertIndexedItem(f.db, {
          service: "onedrive",
          type: "file",
          externalId: `gone-${String(i)}`,
          title: "gone",
          bodyPreview: "",
          modifiedAt: 1,
          metadata: {},
          syncedAt: 1,
        });
        // A row that hangs on the item: the deletion has to take it along.
        upsertGraphEntity(f.db, {
          type: "pr",
          externalId: itemPrimaryKey("onedrive", `gone-${String(i)}`),
          label: "gone",
        });
      }
    });
    const stored = (table: string): number =>
      (
        f.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE external_id LIKE '%gone-%'`).get() as {
          n: number;
        }
      ).n;
    seed.immediate();
    const before = [stored("item"), stored("graph_entity")];
    const stop = await f.keepWriting();
    const failures: string[] = [];
    const left: number[][] = [];
    try {
      for (let run = 0; run < RUNS; run += 1) {
        await syncable.sync(ctx, null).catch((err: unknown) => failures.push(String(err)));
        left.push([stored("item"), stored("graph_entity")]);
        if (run < RUNS - 1) seed.immediate();
      }
    } finally {
      const { writes } = await stop();
      await f.close();
      expect(writes).toBeGreaterThan(0);
    }
    expect(failures).toEqual([]);
    expect(before).toEqual([DELETED, DELETED]);
    expect(left).toEqual(Array.from({ length: RUNS }, () => [0, 0]));
  }, 60_000);
});
