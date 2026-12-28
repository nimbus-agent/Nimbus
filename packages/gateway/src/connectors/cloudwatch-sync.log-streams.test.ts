import { expect, test } from "bun:test";
import { createCloudwatchSyncable, type RunAwsCli } from "./cloudwatch-sync.ts";
import {
  createMemoryIndexDb,
  describeWithFetchRestore,
  expectServiceItemCount,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { awsVault, logGroupsPage, opts } from "./testing/cloudwatch-sync.test-helpers.ts";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describeWithFetchRestore("cloudwatch-sync", () => {
  // ─── peekStreams: !res.ok → return zero-count summary ───────────────────
  // Covers: peekStreams early return when describe-log-streams fails
  test("log group is still indexed when peekStreams call fails", async () => {
    const db = createMemoryIndexDb();

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return { ok: true, text: logGroupsPage(["my-group"]) };
      }
      // describe-log-streams fails
      return { ok: false, text: "access denied" };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    // Group is still indexed (summary.streamCount = 0, no lastEventTimestamp)
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "cloudwatch", 1);
  });

  // ─── peekStreams: malformed JSON → streams array is empty ───────────────
  // Covers: parseJson catch in peekStreams; extractArray returns []
  test("log group indexed with zero streams when peekStreams returns malformed JSON", async () => {
    const db = createMemoryIndexDb();

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return { ok: true, text: logGroupsPage(["my-group"]) };
      }
      return { ok: true, text: "{{ not json }}" };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "cloudwatch", 1);
  });

  // ─── peekStreams: non-array logStreams field ──────────────────────────────
  // Covers: extractArray when arr is not Array → []
  test("log group indexed when logStreams is not an array", async () => {
    const db = createMemoryIndexDb();

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return { ok: true, text: logGroupsPage(["my-group"]) };
      }
      return { ok: true, text: JSON.stringify({ logStreams: "not-an-array" }) };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    expect(r.itemsUpserted).toBe(1);
  });

  // ─── peekStreams: stream entry is not a record → skip (continue) ─────────
  // Covers: asRecord(entry) === undefined → continue inside for loop
  test("skips non-object stream entries in peekStreams", async () => {
    const db = createMemoryIndexDb();

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return { ok: true, text: logGroupsPage(["my-group"]) };
      }
      // logStreams contains non-objects
      return {
        ok: true,
        text: JSON.stringify({
          logStreams: ["not-an-object", 42, null, { logStreamName: "s1" }],
        }),
      };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    expect(r.itemsUpserted).toBe(1);
  });

  // ─── peekStreams: lastEventTimestamp tracking (max selection) ────────────
  // Covers: ts > lastEventTimestamp → update branch; lastEventTimestamp defined → spread
  test("picks the largest lastEventTimestamp across streams in peekStreams", async () => {
    const db = createMemoryIndexDb();
    const now = Date.now();
    const oldest = now - 10000;
    const newest = now - 1000;

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return { ok: true, text: logGroupsPage(["my-group"]) };
      }
      // Two streams with different lastEventTimestamp; newest should win
      return {
        ok: true,
        text: JSON.stringify({
          logStreams: [
            { logStreamName: "s1", lastEventTimestamp: oldest },
            { logStreamName: "s2", lastEventTimestamp: newest },
          ],
        }),
      };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    expect(r.itemsUpserted).toBe(1);

    // Verify lastEventTimestamp was stored in DB metadata
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'cloudwatch' LIMIT 1")
      .get() as { metadata: string } | null;
    expect(row).not.toBeNull();
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["lastEventTimestamp"]).toBe(newest);
  });

  // ─── peekStreams: stream entry missing lastEventTimestamp field ──────────
  // Covers: ts === undefined → does NOT update lastEventTimestamp
  test("handles stream entries without lastEventTimestamp", async () => {
    const db = createMemoryIndexDb();

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return { ok: true, text: logGroupsPage(["my-group"]) };
      }
      return {
        ok: true,
        text: JSON.stringify({
          logStreams: [
            { logStreamName: "s1" }, // no lastEventTimestamp
          ],
        }),
      };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    // Still indexed; lastEventTimestamp should be absent from metadata
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'cloudwatch' LIMIT 1")
      .get() as { metadata: string } | null;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    // lastEventTimestamp from ctx is undefined → null → not spread into metadata
    expect(Object.hasOwn(meta, "lastEventTimestamp")).toBe(false);
  });
});
