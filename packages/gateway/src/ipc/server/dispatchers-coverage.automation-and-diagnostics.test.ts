/**
 * dispatchers-coverage.automation-and-diagnostics.test.ts
 *
 * Branch-coverage tests for `dispatchers.ts`: automation, people, connector and diagnostics.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planNothing } from "../../../test/helpers/empty-update-plan.ts";
import { AutoUpdateCache } from "../../extensions/auto-update-cache.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { diagnosticsRpcSkipped, type ServerCtx } from "./context.ts";
import {
  tryDispatchAutomationRpc,
  tryDispatchConnectorRpc,
  tryDispatchDiagnosticsRpc,
  tryDispatchPeopleRpc,
} from "./dispatchers.ts";
import { RpcMethodError } from "./rpc-error.ts";
import { setupDispatchersTests } from "./testing/dispatchers.test-helpers.ts";
import { makeCtx } from "./testing/dispatchers-coverage.test-helpers.ts";

const { trackedDb } = setupDispatchersTests();

// ---------------------------------------------------------------------------
// Automation RPC — buildAutoUpdateDeps branches
// ---------------------------------------------------------------------------
describe("tryDispatchAutomationRpc — buildAutoUpdateDeps branches", () => {
  const fakeSession = {} as unknown as Parameters<typeof tryDispatchAutomationRpc>[2];

  function makeAutoUpdateBag(
    cache?: AutoUpdateCache,
  ): NonNullable<ServerCtx["options"]["extensionsAutoUpdate"]> {
    return {
      cache: cache ?? new AutoUpdateCache(),
      forcePoll: async () => {},
      performUpgrade: async () => ({ orphanedDependencies: [] }),
      performDowngrade: async () => ({ orphanedDependencies: [] }),
      appendAudit: async () => {},
      getInstalledVersion: async () => null,
      hasPrevVersion: async () => false,
      planUpdate: planNothing,
    };
  }

  test("extension.checkForUpdates with extensionsAutoUpdate but no localIndex → autoUpdate=undefined (early return)", async () => {
    // extensionsAutoUpdate present but localIndex absent → returns undefined
    const ctx = makeCtx({
      extensionsAutoUpdate: makeAutoUpdateBag(),
      // localIndex intentionally absent
    });
    // Without localIndex, dispatchExtensionAutomationRpc throws -32603
    await expect(
      tryDispatchAutomationRpc(ctx, "c1", fakeSession, "extension.checkForUpdates", {}),
    ).rejects.toThrow(/Local index is not available/);
  });

  test("extension.checkForUpdates with extensionsAutoUpdate and localIndex → autoUpdate built", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({
      localIndex,
      extensionsAutoUpdate: makeAutoUpdateBag(),
    });
    // With both present, autoUpdateDeps is built; the dispatch then proceeds into the automation handler
    const out = await tryDispatchAutomationRpc(
      ctx,
      "c1",
      fakeSession,
      "extension.checkForUpdates",
      {},
    );
    // extension.checkForUpdates returns the cached list (empty array when no updates pending)
    expect(Array.isArray(out)).toBe(true);
  });

  test("extension.update with nothing cached changes nothing and says why", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({
      localIndex,
      extensionsAutoUpdate: makeAutoUpdateBag(),
    });
    expect(await tryDispatchAutomationRpc(ctx, "c1", fakeSession, "extension.update", {})).toEqual({
      applied: false,
      reason: "cache_miss",
    });
  });

  test("extension.list answers for a gateway with an extensions folder", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-ext-"));
    const ctx = makeCtx({ localIndex, extensionsDir: tmp });
    expect(await tryDispatchAutomationRpc(ctx, "c1", fakeSession, "extension.list", {})).toEqual({
      extensions: [],
      runtimeEnabled: true,
    });
  });

  test("AutomationRpcError catch: remaps to RpcMethodError (covers line 819)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({ localIndex });
    // extension.install with bad params → AutomationRpcError
    let caught: unknown;
    try {
      await tryDispatchAutomationRpc(ctx, "c1", fakeSession, "extension.install", {
        url: "not-a-url",
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
  });
});

// ---------------------------------------------------------------------------
// extension.eval - ROUTING: tryDispatchAutomationRpc claims it and wires the gate, env and sandbox
// ---------------------------------------------------------------------------
describe("tryDispatchAutomationRpc - extension.eval routing", () => {
  const fakeSession = {} as unknown as Parameters<typeof tryDispatchAutomationRpc>[2];
  const mesh = {
    userMcpProtectedRoots: () => [],
  } as unknown as NonNullable<ServerCtx["options"]["connectorMesh"]>;
  const runner = {
    canConfine: () => null,
  } as unknown as NonNullable<ServerCtx["options"]["sandboxRunner"]>;

  function evalCtx(omit?: "sandboxRunner" | "sandboxDir"): ServerCtx {
    return makeCtx({
      localIndex: new LocalIndex(trackedDb()),
      connectorMesh: mesh,
      ...(omit === "sandboxRunner" ? {} : { sandboxRunner: runner }),
      ...(omit === "sandboxDir" ? {} : { sandboxDir: tmpdir() }),
    });
  }

  test("reaches the handler: bad params are -32602", async () => {
    await expect(
      tryDispatchAutomationRpc(evalCtx(), "c1", fakeSession, "extension.eval", { ids: [] }),
    ).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("with the gate, env and sandbox wired, an unknown id is a per-extension failure (no prompt)", async () => {
    const out = (await tryDispatchAutomationRpc(evalCtx(), "c1", fakeSession, "extension.eval", {
      ids: ["no.such"],
    })) as { results: Array<{ id: string; ok: boolean; error?: { code: string } }> };
    expect(out.results).toHaveLength(1);
    expect(out.results[0]?.ok).toBe(false);
    expect(out.results[0]?.error?.code).toBe("ERR_EXTENSION_NOT_FOUND");
  });

  test("[extensions] runtime = false reaches the handler: -32603 ERR_EXTENSION_EVAL_RUNTIME_DISABLED", async () => {
    const ctx = makeCtx({
      localIndex: new LocalIndex(trackedDb()),
      connectorMesh: mesh,
      sandboxRunner: runner,
      sandboxDir: tmpdir(),
      extensionsRuntimeEnabled: false,
    });
    await expect(
      tryDispatchAutomationRpc(ctx, "c1", fakeSession, "extension.eval", { ids: ["a.b"] }),
    ).rejects.toMatchObject({
      rpcCode: -32603,
      message: expect.stringContaining("ERR_EXTENSION_EVAL_RUNTIME_DISABLED"),
    });
  });

  test("without a sandbox runner or sandboxDir the method refuses -32603", async () => {
    for (const omit of ["sandboxRunner", "sandboxDir"] as const) {
      await expect(
        tryDispatchAutomationRpc(evalCtx(omit), "c1", fakeSession, "extension.eval", {
          ids: ["a.b"],
        }),
      ).rejects.toMatchObject({ rpcCode: -32603 });
    }
  });
});

// ---------------------------------------------------------------------------
// People RPC — error catch
// ---------------------------------------------------------------------------
describe("tryDispatchPeopleRpc — error remapping", () => {
  test("PeopleRpcError from inner dispatch remaps to RpcMethodError", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({ localIndex });
    // people.get with invalid id param → PeopleRpcError(-32602)
    let caught: unknown;
    try {
      tryDispatchPeopleRpc(ctx, "people.get", null);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    if (caught instanceof RpcMethodError) {
      expect(caught.rpcCode).toBe(-32602);
    }
  });

  test("non-PeopleRpcError propagates unchanged", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const badCtx = {
      ...makeCtx({ localIndex }),
      options: {
        ...makeCtx({ localIndex }).options,
        localIndex: {
          getDatabase: () => {
            throw new Error("raw people error");
          },
          listItemsForAuthor: () => [],
        } as unknown as LocalIndex,
        vault: createMockVault(),
        version: "test",
        listenPath: "",
      },
    };
    expect(() => tryDispatchPeopleRpc(badCtx, "people.list", {})).toThrow("raw people error");
  });

  test("people.search hits and returns results (covers out.kind==='hit' branch)", () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({ localIndex });
    const out = tryDispatchPeopleRpc(ctx, "people.search", { query: "test" }) as Record<
      string,
      unknown
    >;
    expect(Array.isArray(out)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Connector RPC — hit path + error catch
// ---------------------------------------------------------------------------
describe("tryDispatchConnectorRpc — hit path + error remapping", () => {
  test("connector.listStatus hit path returns connector statuses with good localIndex", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({ localIndex });
    // One record per configured connector, so none on an empty index.
    expect(await tryDispatchConnectorRpc(ctx, "connector.listStatus", {}, "c1")).toEqual([]);
  });

  test("ConnectorRpcError from inner dispatch remaps to RpcMethodError (connector.addMcp without toolExecutor)", async () => {
    // connector.addMcp with no toolExecutor throws ConnectorRpcError(-32603)
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({ localIndex });
    let caught: unknown;
    try {
      // addMcp normally checks toolExecutor first — because dispatchers.ts creates a toolExecutor,
      // this actually proceeds. Instead use connector.setConfig with bad params → ConnectorRpcError.
      await tryDispatchConnectorRpc(ctx, "connector.setConfig", { serviceId: "!!invalid!!" }, "c1");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
  });

  test("non-ConnectorRpcError propagates unchanged from dispatchConnectorRpc", async () => {
    // Build a LocalIndex proxy whose persistedConnectorStatuses() — the collaborator
    // handleConnectorListStatus actually calls — throws a raw (non-ConnectorRpcError) Error.
    // tryDispatchConnectorRpc's catch must re-throw it unchanged (the `throw e` arm), NOT
    // remap it to RpcMethodError (that remap is reserved for ConnectorRpcError).
    const db = trackedDb();
    const realIndex = new LocalIndex(db);
    const badLocalIndex = new Proxy(realIndex, {
      get(target, prop) {
        if (prop === "persistedConnectorStatuses") {
          return () => {
            throw new Error("raw connector error");
          };
        }
        const value = (target as unknown as Record<string | symbol, unknown>)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ctx = makeCtx({ localIndex: badLocalIndex });
    await expect(tryDispatchConnectorRpc(ctx, "connector.listStatus", {}, "c1")).rejects.toThrow(
      "raw connector error",
    );
  });
});

// ---------------------------------------------------------------------------
// Diagnostics RPC — sandboxRunner + extensionsAutoUpdateDiag spreads
// ---------------------------------------------------------------------------
describe("tryDispatchDiagnosticsRpc — optional spread branches", () => {
  test("diag.snapshot reports the sandbox of the runner it was given", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-diag-"));
    const fakeSandboxRunner = {
      platform: "linux" as const,
      isFullyActive: () => true,
      degradedReason: () => null,
      run: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    } as unknown as NonNullable<ServerCtx["options"]["sandboxRunner"]>;
    const ctx = makeCtx({
      localIndex,
      dataDir: tmp,
      sandboxRunner: fakeSandboxRunner,
    });
    // Without a runner the same section says "sandbox runner unavailable".
    expect(await tryDispatchDiagnosticsRpc(ctx, "diag.snapshot", {})).toMatchObject({
      sandbox: {
        platform_capabilities: { network: "per_host", reason: null },
        linux_helper: { available: true, reason: null },
      },
    });
  });

  test("diag.snapshot reports the extension update check it was given", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-diag2-"));
    const ctx = makeCtx({
      localIndex,
      dataDir: tmp,
      extensionsAutoUpdateDiag: {
        cachedUpdatesCount: () => 0,
        intervalHours: 24,
        airGapBlocked: false,
      },
    });
    expect(await tryDispatchDiagnosticsRpc(ctx, "diag.snapshot", {})).toMatchObject({
      extensions: {
        auto_update: { cached_updates_count: 0, interval_hours: 24, air_gap_blocked: false },
      },
    });
  });

  test("an error that is not a DiagnosticsRpcError passes through unchanged", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const badCtx = {
      ...makeCtx({ localIndex }),
      options: {
        ...makeCtx({ localIndex }).options,
        localIndex: {
          getDatabase: () => {
            throw new Error("raw diag error");
          },
        } as unknown as LocalIndex,
        dataDir: "/tmp",
        vault: createMockVault(),
        version: "test",
        listenPath: "",
      },
    };
    await expect(tryDispatchDiagnosticsRpc(badCtx, "diag.snapshot", {})).rejects.toThrow(
      /^raw diag error$/,
    );
  });

  test("index.metrics is routed to the diagnostics dispatcher and counts the index", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-diag3-"));
    const ctx = makeCtx({ localIndex, dataDir: tmp });
    expect(await tryDispatchDiagnosticsRpc(ctx, "index.metrics", {})).toMatchObject({
      totalItems: 0,
      itemCountByService: {},
    });
  });

  test("index.health is ROUTED to the diagnostics dispatcher, not skipped", async () => {
    // The bug this pins, found only by running against a live gateway: `dispatchers.ts` keeps its
    // OWN allow-list of which `index.*` methods reach the diagnostics handler (deliberately
    // minimum-necessary). Adding a `case` inside `dispatchDiagnosticsRpc` is NOT enough — every
    // unit test that calls that function directly bypasses this gate, so the whole feature
    // returned "Method not found: index.health" over a real socket while 60+ tests were green.
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-diag-health-"));
    const ctx = makeCtx({ localIndex, dataDir: tmp });
    const out = await tryDispatchDiagnosticsRpc(ctx, "index.health", {});
    // `diagnosticsRpcSkipped` is the sentinel meaning "not my method" — the caller then falls
    // through to -32601. Asserting merely "defined" would pass on that sentinel.
    expect(out).not.toBe(diagnosticsRpcSkipped);
    expect(out).toHaveProperty("confidence");
  });

  test("db.* is routed to the diagnostics dispatcher; an unknown db method is skipped", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-diag4-"));
    const ctx = makeCtx({ localIndex, dataDir: tmp });
    expect(await tryDispatchDiagnosticsRpc(ctx, "db.verify", {})).toMatchObject({ clean: true });
    // Skipped means "not my method": the caller then answers -32601.
    expect(await tryDispatchDiagnosticsRpc(ctx, "db.tables", {})).toBe(diagnosticsRpcSkipped);
  });

  test("diag.snapshot is refused without a local index, even with a data folder", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-diag5-"));
    const ctx = makeCtx({ dataDir: tmp });
    await expect(tryDispatchDiagnosticsRpc(ctx, "diag.snapshot", {})).rejects.toMatchObject({
      rpcCode: -32603,
      message: "Diagnostics require local index and dataDir",
    });
  });
});
