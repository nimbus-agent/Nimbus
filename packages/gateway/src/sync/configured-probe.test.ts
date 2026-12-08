/**
 * macOS Vault recovery, Task 4: a connector whose credential another build stored is
 * `unauthenticated`, never `not_configured`; the run stops before the egress row and `sync()`.
 */
import { describe, expect, test } from "bun:test";
import os from "node:os";
import pino from "pino";

import { getConnectorHealth, transitionHealth } from "../connectors/health.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { createUnreadableLedger } from "../vault/unreadable-ledger.ts";
import { connectorUnreadableDetail } from "../vault/vault-recovery-messages.ts";
import { probeConnectorConfigured, recordingVault } from "./configured-probe.ts";
import { ProviderRateLimiter } from "./rate-limiter.ts";
import { SyncScheduler } from "./scheduler.ts";
import { unboundSyncCapabilities } from "./sync-capabilities.ts";
import { type SyncResult, UnauthenticatedError } from "./types.ts";

const credentialFor = () => ({ credential: "personal" as const });

function probeCtx(seed: Record<string, string> = {}, unreadable: readonly string[] = []) {
  const vault = createMemoryVault();
  const ledger = createUnreadableLedger();
  for (const key of unreadable) ledger.record(key);
  const ready = Promise.all(Object.entries(seed).map(([k, v]) => vault.set(k, v)));
  return { vault, ledger, ready, credentialFor };
}

describe("probeConnectorConfigured", () => {
  test("a configured connector returns true and marks nothing", async () => {
    const c = probeCtx({ "github.pat": "x" }, ["slack.bot_token"]);
    await c.ready;
    expect(await probeConnectorConfigured({ ...c, vaultLedger: c.ledger }, "github")).toBe(true);
    expect(c.ledger.connectors()).toEqual([]);
  });

  test("an unconfigured connector with no ledger entry returns false", async () => {
    const c = probeCtx();
    expect(await probeConnectorConfigured({ ...c, vaultLedger: c.ledger }, "github")).toBe(false);
  });

  test("without a ledger the answer is unchanged", async () => {
    const c = probeCtx();
    expect(await probeConnectorConfigured({ ...c }, "github")).toBe(false);
  });

  test("an affected connector throws UnauthenticatedError carrying M4", async () => {
    const c = probeCtx({}, ["github.pat"]);
    const err = await probeConnectorConfigured({ ...c, vaultLedger: c.ledger }, "github").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UnauthenticatedError);
    expect((err as UnauthenticatedError).detail).toBe(connectorUnreadableDetail("github"));
    expect(c.ledger.connectors()).toEqual(["github"]);
  });

  test("the recording vault forwards probeReadable only when the inner vault has one", async () => {
    const plain = recordingVault(createMemoryVault(), []);
    expect(plain.probeReadable).toBeUndefined();
    const seen: string[] = [];
    const inner = createMemoryVault();
    inner.probeReadable = async (key) => {
      seen.push(key);
      return "unreadable";
    };
    const wrapped = recordingVault(inner, []);
    expect(await wrapped.probeReadable?.("github.pat")).toBe("unreadable");
    expect(seen).toEqual(["github.pat"]);
  });

  test("a derived connector is classified by the keys its probe read", async () => {
    const c = probeCtx({}, ["aws.access_key_id"]);
    const err = await probeConnectorConfigured({ ...c, vaultLedger: c.ledger }, "athena").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UnauthenticatedError);
    expect(c.ledger.connectors()).toContain("athena");
  });

  test("an unaffected connector behaves as before", async () => {
    const c = probeCtx({}, ["github.pat"]);
    expect(await probeConnectorConfigured({ ...c, vaultLedger: c.ledger }, "slack")).toBe(false);
    expect(c.ledger.connectors()).toEqual([]);
  });
});

function build(unreadable: readonly string[]) {
  const db = openMemoryIndexDatabase();
  const ledger = createUnreadableLedger();
  for (const key of unreadable) ledger.record(key);
  const vault = createMemoryVault();
  const egress: string[] = [];
  const notes: string[] = [];
  let syncCalls = 0;
  const sched = new SyncScheduler(
    {
      ...unboundSyncCapabilities(),
      db,
      vault,
      vaultLedger: ledger,
      logger: pino({ level: "silent" }),
      rateLimiter: new ProviderRateLimiter(),
      sandboxCwd: os.tmpdir(),
      credentialFor,
      runTeamList: async () => [],
      depth: "full",
    },
    {},
    {
      isOnline: async () => true,
      appendSyncEgress: (row) => {
        egress.push(row.destination);
      },
      notify: async (title) => {
        notes.push(title);
      },
    },
  );
  const register = (serviceId: string) =>
    sched.register({
      serviceId,
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        syncCalls += 1;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    });
  return { db, sched, vault, egress, notes, register, syncCalls: () => syncCalls };
}

describe("the scheduler records an unreadable credential as unauthenticated", () => {
  test("a forced run: unauthenticated with M4, no sync(), no egress row", async () => {
    const t = build(["github.pat"]);
    t.register("github");
    await t.sched.forceSync("github").catch(() => undefined);
    const h = getConnectorHealth(t.db, "github");
    expect(h.state).toBe("unauthenticated");
    expect(h.lastError).toBe(connectorUnreadableDetail("github"));
    expect(t.syncCalls()).toBe(0);
    expect(t.egress).toEqual([]);
    await t.sched.stop();
    t.db.close();
  });

  test("a row that said not_configured ends unauthenticated and is not run again", async () => {
    const t = build(["github.pat"]);
    t.register("github");
    transitionHealth(t.db, "github", { type: "not_configured" });
    await t.sched.forceSync("github").catch(() => undefined);
    expect(getConnectorHealth(t.db, "github").state).toBe("unauthenticated");
    // A control connector that IS configured: its sync proves the started scheduler ran a tick.
    await t.vault.set("linear.api_key", "k");
    const ran = Promise.withResolvers<void>();
    t.sched.register({
      serviceId: "linear",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        ran.resolve();
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    });
    t.sched.start();
    await ran.promise;
    await t.sched.stop();
    expect(t.syncCalls()).toBe(0);
    expect(t.notes).toEqual(["Nimbus connector lost authentication"]);
    t.db.close();
  });

  test("a connector whose keys are merely absent is still not_configured", async () => {
    const t = build([]);
    t.register("github");
    await t.sched.forceSync("github");
    expect(getConnectorHealth(t.db, "github").state).toBe("not_configured");
    expect(t.syncCalls()).toBe(0);
    expect(t.egress).toEqual([]);
    await t.sched.stop();
    t.db.close();
  });
});
