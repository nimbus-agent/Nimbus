import { afterEach, describe, expect, test } from "bun:test";
import pino from "pino";
import { openLockFixture } from "../../test/helpers/lock-fixture.ts";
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
    const stop = await f.keepWriting();
    const failures: string[] = [];
    try {
      for (let run = 0; run < RUNS; run += 1) {
        await syncable.sync(ctx, null).catch((err: unknown) => failures.push(String(err)));
      }
    } finally {
      const { writes } = await stop();
      await f.close();
      expect(writes).toBeGreaterThan(0);
    }
    expect(failures).toEqual([]);
  }, 60_000);
});
