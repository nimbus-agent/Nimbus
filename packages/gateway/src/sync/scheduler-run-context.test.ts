import { describe, expect, test } from "bun:test";
import os from "node:os";
import pino from "pino";
import { refreshStoredItemFingerprints } from "../guard/fingerprints.ts";
import { getGuardContext, setGuardContext } from "../guard/guard-context.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { ProviderRateLimiter } from "./rate-limiter.ts";
import { SyncScheduler } from "./scheduler.ts";
import { buildServiceContext } from "./scheduler-run-context.ts";
import { unboundSyncCapabilities } from "./sync-capabilities.ts";
import type { SyncResult, SyncRuntimeContext } from "./types.ts";

async function jiraContext(): Promise<SyncRuntimeContext> {
  const ctx: SyncRuntimeContext = {
    ...unboundSyncCapabilities(),
    db: openMemoryIndexDatabase(),
    vault: createMemoryVault(),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter(),
    sandboxCwd: os.tmpdir(),
    credentialFor: () => ({ credential: "personal" }),
    runTeamList: async () => [],
    depth: "full",
  };
  // `jira` is a real manifest id: seed its credential so the run is not skipped as unconfigured.
  await ctx.vault.set("jira.api_token", "t");
  return ctx;
}

describe("the per-run sync context", () => {
  test("recordOwnAddress writes the owner's address to the guard table", async () => {
    const root = await jiraContext();
    const ctx = buildServiceContext(root, "gmail", "full");
    expect(ctx.recordOwnAddress?.("Me@Example.com", "gmail")).toBe(true);
    expect(ctx.recordOwnAddress?.("me@example.com", "gmail")).toBe(false);
    expect(root.db.query("SELECT address FROM guard_own_address").all()).toEqual([
      { address: "me@example.com" },
    ]);
  });

  test("a new own address reloads the guard context; a repeat does not", async () => {
    const root = await jiraContext();
    setGuardContext({
      salt: new Uint8Array(32).fill(1),
      own: { domains: new Set(), addresses: new Set() },
    });
    try {
      const ctx = buildServiceContext(root, "gmail", "full");
      expect(ctx.recordOwnAddress?.("me@gmail.com", "gmail")).toBe(true);
      expect(getGuardContext()?.own.addresses.has("me@gmail.com")).toBe(true);
      expect(getGuardContext()?.salt).toEqual(new Uint8Array(32).fill(1));
    } finally {
      setGuardContext(undefined);
    }
  });

  test("I3: a new own address re-fingerprints the owner's mail indexed before it", async () => {
    const root = await jiraContext();
    setGuardContext({
      salt: new Uint8Array(32).fill(1),
      own: { domains: new Set(), addresses: new Set() },
    });
    try {
      root.db
        .query(
          "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('gm:1', 'gmail', 'email', 'gm1', 'Hi', 'jane@cust.com', ?, 1, 1)",
        )
        .run(JSON.stringify({ from: "Me <me@gmail.com>" }));
      refreshStoredItemFingerprints(root.db, ["gm:1"]);
      const rows = (): number =>
        (root.db.query("SELECT COUNT(*) AS n FROM guard_fp").get() as { n: number }).n;
      expect(rows()).toBeGreaterThan(0);
      const ctx = buildServiceContext(root, "gmail", "full");
      expect(ctx.recordOwnAddress?.("me@gmail.com", "gmail")).toBe(true);
      for (let i = 0; i < 200 && rows() > 0; i++) await new Promise((r) => setTimeout(r, 5));
      expect(rows()).toBe(0);
    } finally {
      setGuardContext(undefined);
    }
  });

  test("a run that answers forceSync is marked forced; a scheduled run is not", async () => {
    const seen: Array<boolean | undefined> = [];
    const sched = new SyncScheduler(await jiraContext());
    sched.register({
      serviceId: "jira",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(ctx): Promise<SyncResult> {
        seen.push(ctx.forced);
        return { cursor: "c1", itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    });
    sched.start();
    await new Promise((r) => setTimeout(r, 100));
    await sched.forceSync("jira");
    sched.stop();

    expect(seen).toEqual([undefined, true]);
  });

  test("an absent extra is an absent key, never a key holding undefined or false", async () => {
    const ctx = await jiraContext();
    const plain = buildServiceContext(ctx, "jira", "full", { forced: false });
    expect("forced" in plain).toBe(false);
    expect("historyFloorMs" in plain).toBe(false);
    const both = buildServiceContext(ctx, "jira", "summary", { forced: true, historyFloorMs: 5 });
    expect(both.forced).toBe(true);
    expect(both.historyFloorMs).toBe(5);
    expect(both.depth).toBe("summary");
  });
});
