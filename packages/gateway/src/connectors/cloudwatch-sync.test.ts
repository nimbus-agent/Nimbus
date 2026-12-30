import { expect, test } from "bun:test";
import { createCloudwatchSyncable, type RunAwsCli } from "./cloudwatch-sync.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  expectSyncNoopResult,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { awsVault, logGroupsPage, opts } from "./testing/cloudwatch-sync.test-helpers.ts";

/** Vault missing all credentials — awsCredentialsExtra returns null → noop. */
function emptyAwsVault(): ReturnType<typeof createStubVault> {
  return createStubVault({
    "aws.access_key_id": null,
    "aws.secret_access_key": null,
    "aws.default_region": null,
    "aws.profile": null,
  });
}

/** Profile-only vault — awsCredentialsExtra returns non-null. */
function profileOnlyVault(): ReturnType<typeof createStubVault> {
  return createStubVault({
    "aws.access_key_id": null,
    "aws.secret_access_key": null,
    "aws.default_region": null,
    "aws.profile": "my-profile",
  });
}

// ---------------------------------------------------------------------------
// RunAwsCli stub builders
// ---------------------------------------------------------------------------

/** A stub runner that returns a fixed response for every call. */
function stubRunner(ok: boolean, text: string): RunAwsCli {
  return async (_ctx, _args) => ({ ok, text });
}

function streamsPage(count: number, latestTimestamp?: number, nextToken?: string): string {
  const streams = Array.from({ length: count }, (_, i) => ({
    logStreamName: `stream-${i}`,
    lastEventTimestamp: latestTimestamp !== undefined ? latestTimestamp - i * 1000 : undefined,
  }));
  const body: Record<string, unknown> = { logStreams: streams };
  if (nextToken !== undefined) {
    body["nextToken"] = nextToken;
  }
  return JSON.stringify(body);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describeWithFetchRestore("cloudwatch-sync", () => {
  // ─── noop when AWS credentials are missing ─────────────────────────────
  test("no-op when AWS credentials are missing", async () => {
    const db = createMemoryIndexDb();
    const sync = createCloudwatchSyncable({
      ensureCloudwatchMcpRunning: async () => {},
    });
    const r = await sync.sync(syncTestContext(db, emptyAwsVault(), "cloudwatch"), null);
    expectSyncNoopResult(r);
    expectServiceItemCount(db, "cloudwatch", 0);
  });

  // ─── noop with profile-only still proceeds ─────────────────────────────
  test("proceeds with profile-only AWS credentials (no access key)", async () => {
    const db = createMemoryIndexDb();
    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return { ok: true, text: logGroupsPage(["my-group"]) };
      }
      // peekStreams: describe-log-streams
      return { ok: true, text: streamsPage(2, Date.now() - 1000) };
    };
    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, profileOnlyVault(), "cloudwatch"), null);
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-cw1:");
  });

  // ─── first page fails (page===0) → syncPassCursorParseEmpty ────────────
  // Covers: !res.ok branch when page === 0
  test("fails the run when describe-log-groups first page fails", async () => {
    const db = createMemoryIndexDb();
    const runner = stubRunner(false, "access denied");
    const sync = createCloudwatchSyncable(opts(runner));
    await expect(sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null)).rejects.toThrow(
      "aws logs describe-log-groups: the aws command failed",
    );
    expectServiceItemCount(db, "cloudwatch", 0);
  });

  // ─── happy path: single log group, streams ok ───────────────────────────
  test("indexes one log group with stream metadata and advances cursor", async () => {
    const db = createMemoryIndexDb();
    const latestTs = Date.now() - 5000;

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return { ok: true, text: logGroupsPage(["my-log-group"]) };
      }
      // describe-log-streams
      return { ok: true, text: streamsPage(3, latestTs) };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-cw1:");
    expectServiceItemCount(db, "cloudwatch", 1);
  });

  // ─── empty log groups list → success with 0 upserts ───────────────────
  test("returns success with 0 upserts when log groups list is empty", async () => {
    const db = createMemoryIndexDb();
    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return { ok: true, text: logGroupsPage([]) };
      }
      return { ok: false, text: "" };
    };
    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-cw1:");
  });

  // ─── malformed JSON → treated as empty page ─────────────────────────────
  // Covers: parseJson catch → undefined; extractArray(undefined) → []; nextToken(undefined) → null
  test("fails the run on invalid JSON from describe-log-groups", async () => {
    const db = createMemoryIndexDb();
    const runner = stubRunner(true, "not valid json {{{{");
    const sync = createCloudwatchSyncable(opts(runner));
    await expect(sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null)).rejects.toThrow(
      "aws logs describe-log-groups: the answer was not JSON",
    );
  });

  // ─── nextToken present → the next run reads the second page ─────────────
  test("a run reads one page of log groups, and the next run goes on with nextToken", async () => {
    const db = createMemoryIndexDb();
    let logGroupCall = 0;

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        logGroupCall += 1;
        if (logGroupCall === 1) {
          return { ok: true, text: logGroupsPage(["group-1"], "page-2-token") };
        }
        expect(args).toContain("page-2-token");
        return { ok: true, text: logGroupsPage(["group-2"]) };
      }
      // describe-log-streams
      return { ok: true, text: streamsPage(1, Date.now() - 1000) };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const ctx = syncTestContext(db, awsVault(), "cloudwatch");
    const first = await sync.sync(ctx, null);
    expect([logGroupCall, first.itemsUpserted]).toEqual([1, 1]);
    const second = await sync.sync(ctx, first.cursor);
    expect([logGroupCall, second.itemsUpserted]).toEqual([2, 1]);
    expectServiceItemCount(db, "cloudwatch", 2);
  });

  // ─── nextToken is empty string → stop paginating ────────────────────────
  // Covers: nextToken() when tok === "" → null → loop breaks
  test("treats empty-string nextToken as end of pages", async () => {
    const db = createMemoryIndexDb();
    let logGroupCall = 0;

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        logGroupCall += 1;
        return {
          ok: true,
          text: JSON.stringify({
            logGroups: [
              {
                logGroupName: "group-only",
                arn: "arn:aws:logs:us-east-1:123:log-group:group-only",
                storedBytes: 0,
                creationTime: Date.now() - 1000,
              },
            ],
            nextToken: "",
          }),
        };
      }
      return { ok: true, text: streamsPage(0) };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);
    // Empty nextToken → only one page fetched
    expect(logGroupCall).toBe(1);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── second page fails → that run fails, and what was read stays ────────
  test("a later page that fails fails its run and keeps what the first one brought", async () => {
    const db = createMemoryIndexDb();
    let logGroupCall = 0;

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        logGroupCall += 1;
        if (logGroupCall === 1) {
          return { ok: true, text: logGroupsPage(["group-1"], "next-tok") };
        }
        return { ok: false, text: "throttled" };
      }
      return { ok: true, text: streamsPage(1, Date.now() - 2000) };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const ctx = syncTestContext(db, awsVault(), "cloudwatch");
    const first = await sync.sync(ctx, null);
    await expect(sync.sync(ctx, first.cursor)).rejects.toThrow("aws logs describe-log-groups");
    expectServiceItemCount(db, "cloudwatch", 1);
  });

  // ─── processLogGroup: entry is not a record → groupName undefined ─────────
  // Covers: asRecord(entry) === undefined → groupName undefined → no peekStreams
  //         mapCloudwatchLogGroupToItem returns null → skip
  test("skips non-object log group entries", async () => {
    const db = createMemoryIndexDb();

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return {
          ok: true,
          text: JSON.stringify({ logGroups: ["not-an-object", 42, null] }),
        };
      }
      return { ok: false, text: "" };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    expect(r.itemsUpserted).toBe(0);
  });

  // ─── processLogGroup: logGroupName is empty string → no peekStreams ───────
  // Covers: groupName === "" branch; mapCloudwatchLogGroupToItem → null → skip
  test("skips log group entries with empty logGroupName", async () => {
    const db = createMemoryIndexDb();

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return {
          ok: true,
          text: JSON.stringify({
            logGroups: [{ logGroupName: "" }],
          }),
        };
      }
      return { ok: false, text: "" };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    expect(r.itemsUpserted).toBe(0);
  });

  // ─── processLogGroupPage: MAX_LOG_GROUPS cap ────────────────────────────
  // Covers: state.seen >= MAX_LOG_GROUPS → break inside loop
  test("respects MAX_LOG_GROUPS cap and stops processing after 500 entries", async () => {
    const db = createMemoryIndexDb();

    // Provide 501 groups in one page — cap is 500
    const manyGroups = Array.from({ length: 501 }, (_, i) => ({
      logGroupName: `group-${i}`,
      arn: `arn:aws:logs:us-east-1:123:log-group:group-${i}`,
      storedBytes: 0,
      creationTime: Date.now() - 1000,
    }));

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return {
          ok: true,
          text: JSON.stringify({ logGroups: manyGroups }),
        };
      }
      // describe-log-streams
      return { ok: true, text: streamsPage(1, Date.now() - 500) };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    // MAX_LOG_GROUPS = 500
    expect(r.itemsUpserted).toBe(500);
    expectServiceItemCount(db, "cloudwatch", 500);
  });

  // ─── multiple log groups → all indexed ────────────────────────────────
  test("indexes multiple log groups from one page", async () => {
    const db = createMemoryIndexDb();

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        return { ok: true, text: logGroupsPage(["g1", "g2", "g3"]) };
      }
      return { ok: true, text: streamsPage(2, Date.now() - 3000) };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    expect(r.itemsUpserted).toBe(3);
    expectServiceItemCount(db, "cloudwatch", 3);
  });

  // ─── extractArray: record present but key value is not array ────────────
  // Covers extractArray line: arr not Array.isArray → return []
  test("handles non-array value for logGroups key gracefully", async () => {
    const db = createMemoryIndexDb();
    const runner = stubRunner(true, JSON.stringify({ logGroups: "should-be-array" }));
    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-cw1:");
  });

  // ─── nextToken: nextToken field not in response → null → stop ────────────
  // Covers: nextToken returns null when field absent → loop breaks
  test("stops paginating when no nextToken in response", async () => {
    const db = createMemoryIndexDb();
    let callCount = 0;

    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "describe-log-groups") {
        callCount += 1;
        return { ok: true, text: logGroupsPage(["single-group"]) }; // no nextToken field
      }
      return { ok: true, text: streamsPage(0) };
    };

    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);

    expect(callCount).toBe(1);
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── serviceId / defaultIntervalMs / initialSyncDepthDays metadata ───────
  test("syncable has correct service metadata", () => {
    const sync = createCloudwatchSyncable({
      ensureCloudwatchMcpRunning: async () => {},
    });
    expect(sync.serviceId).toBe("cloudwatch");
    expect(sync.defaultIntervalMs).toBe(2 * 60 * 1000);
    expect(sync.initialSyncDepthDays).toBe(30);
  });

  // ─── default runAwsCli injection (no override → awsCliJson used) ─────────
  // Covers: options.runAwsCli ?? awsCliJson (null-coalescing branch where runAwsCli absent)
  // We verify the syncable is created without crashing and has the right service id.
  test("creates syncable without explicit runAwsCli injection", () => {
    const sync = createCloudwatchSyncable({
      ensureCloudwatchMcpRunning: async () => {},
      // no runAwsCli — defaults to awsCliJson
    });
    expect(sync.serviceId).toBe("cloudwatch");
  });

  // ─── nextToken is a non-record (e.g. top-level JSON is an array) ─────────
  // Covers: nextToken() when asRecord(parsed) === undefined → null
  test("handles top-level JSON array (non-record) without crashing", async () => {
    const db = createMemoryIndexDb();
    // Valid JSON but parsed is an array, not a record
    const runner = stubRunner(true, JSON.stringify([]));
    const sync = createCloudwatchSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "cloudwatch"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-cw1:");
  });
});
