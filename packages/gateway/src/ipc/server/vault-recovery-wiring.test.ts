/**
 * The server forwards `ctx.options.vaultLedger` (macOS Vault recovery) into the two dispatch
 * contexts that read it: `diag.snapshot.vaultRecovery` (for `nimbus doctor`) and `data.export`'s
 * `skippedUnreadable` (for M7). A dropped forwarding line fails nothing at the type level (both
 * fields are optional), so each test observes the effect.
 *
 * Lives beside `dispatchers-wiring.test.ts`, which is at its file-size baseline.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSeededInMemoryDb } from "../../../test/helpers/migrated-db-seed.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { createUnreadableLedger } from "../../vault/unreadable-ledger.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { createStreamRegistry } from "../engine-ask-stream.ts";
import type { ServerCtx } from "./context.ts";
import { tryDispatchDataRpc, tryDispatchDiagnosticsRpc } from "./dispatchers.ts";
import type { CreateIpcServerOptions } from "./options.ts";

const openDbs: Database[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshIndex(): LocalIndex {
  const db = openSeededInMemoryDb(CURRENT_SCHEMA_VERSION);
  openDbs.push(db);
  return new LocalIndex(db);
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** The owner approves every consent request, as a connected client answering `consent.respond`. */
function approvingConsent(): ConsentCoordinatorImpl {
  const impl: ConsentCoordinatorImpl = new ConsentCoordinatorImpl((clientId) => (notification) => {
    const requestId = (notification.params as Record<string, unknown> | undefined)?.["requestId"];
    if (typeof requestId !== "string") throw new Error("consent.request without a requestId");
    queueMicrotask(() => {
      impl.handleRespond(clientId, { requestId, approved: true });
    });
  });
  return impl;
}

function harness(overrides: Partial<CreateIpcServerOptions>): ServerCtx {
  return {
    options: { listenPath: "", vault: createMockVault(), version: "test", ...overrides },
    consentImpl: approvingConsent(),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => undefined,
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => "unknown",
  };
}

describe("diag.snapshot — the Vault recovery ledger is forwarded", () => {
  test("the snapshot names the unreadable key and its connectors", async () => {
    const ledger = createUnreadableLedger();
    ledger.record("github.pat");
    const ctx = harness({
      localIndex: freshIndex(),
      dataDir: tempDir("vault-rec-wiring-diag-"),
      vaultLedger: ledger,
    });
    const out = (await tryDispatchDiagnosticsRpc(ctx, "diag.snapshot", {})) as Record<
      string,
      unknown
    >;
    expect(out["vaultRecovery"]).toEqual({
      unreadableKeys: ["github.pat"],
      connectors: ["github", "github_actions", "github_billing", "github_security", "supply_chain"],
      authTargets: ["github"],
      recoveryCommands: ["nimbus connector auth github"],
      reenterKeys: [],
      reinstallPublishers: [],
      reinstallKeys: [],
      regenerated: [],
    });
  });

  test("no ledger → no vaultRecovery field", async () => {
    const ctx = harness({ localIndex: freshIndex(), dataDir: tempDir("vault-rec-wiring-diag2-") });
    const out = (await tryDispatchDiagnosticsRpc(ctx, "diag.snapshot", {})) as Record<
      string,
      unknown
    >;
    expect(Object.hasOwn(out, "vaultRecovery")).toBe(false);
  });
});

describe("data.export — the Vault recovery ledger is forwarded", () => {
  test("an unreadable key is reported in skippedUnreadable", async () => {
    const inner = createMockVault();
    await inner.set("slack.token", "xoxb-readable");
    const ledger = createUnreadableLedger();
    ledger.record("github.pat");
    // What the recovering vault does for an item a different build stored: listed, reads null.
    const vault: NimbusVault = {
      get: (key) => inner.get(key),
      set: (key, value) => inner.set(key, value),
      delete: (key) => inner.delete(key),
      listKeys: async (prefix) => [...(await inner.listKeys(prefix)), "github.pat"],
    };
    const ctx = harness({ localIndex: freshIndex(), vault, vaultLedger: ledger });
    const out = (await tryDispatchDataRpc(
      ctx,
      "data.export",
      { output: join(tempDir("vault-rec-wiring-export-"), "b.tar.gz"), passphrase: "pw" },
      "c1",
    )) as { skippedUnreadable?: unknown; itemsExported?: unknown };
    expect(out.skippedUnreadable).toEqual(["github.pat"]);
    expect(out.itemsExported).toBe(1);
  }, 30_000);
});
