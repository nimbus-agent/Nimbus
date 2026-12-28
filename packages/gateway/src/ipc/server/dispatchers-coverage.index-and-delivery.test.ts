/**
 * dispatchers-coverage.index-and-delivery.test.ts
 *
 * Branch-coverage tests for `dispatchers.ts`: metrics, preflight, deployment, reindex, reembed, regraph,
 * glossary and ownership.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { DeploymentRpcError } from "../deployment-rpc.ts";
import {
  metricsRpcSkipped,
  phase4RpcSkipped,
  preflightRpcSkipped,
  type ServerCtx,
} from "./context.ts";
import {
  tryDispatchDeploymentRpc,
  tryDispatchGlossaryRpc,
  tryDispatchIndexReembedRpc,
  tryDispatchIndexRegraphRpc,
  tryDispatchMetricsRpc,
  tryDispatchOwnershipRpc,
  tryDispatchPreflightRpc,
  tryDispatchReindexRpc,
} from "./dispatchers.ts";
import { RpcMethodError } from "./rpc-error.ts";
import { setupDispatchersTests } from "./testing/dispatchers.test-helpers.ts";
import { makeCtx } from "./testing/dispatchers-coverage.test-helpers.ts";

const { trackedDb } = setupDispatchersTests();

// ---------------------------------------------------------------------------
// Metrics RPC — body coverage
// ---------------------------------------------------------------------------
describe("tryDispatchMetricsRpc — body with configDir", () => {
  test("metrics.dora with localIndex + configDir dispatches and returns a result (hit path)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-metrics-"));
    writeFileSync(join(tmp, "nimbus.toml"), '[metrics.dora.svc-a]\nrepos = ["github:acme/a"]\n');
    const ctx = makeCtx({ localIndex, configDir: tmp });
    const out = (await tryDispatchMetricsRpc(ctx, "metrics.dora", {
      service: "svc-a",
      since: "7d",
    })) as Record<string, unknown>;
    expect(out["service"]).toBe("svc-a");
  });

  test("MetricsRpcError from dispatchMetricsRpc remaps to RpcMethodError", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-metrics-"));
    const ctx = makeCtx({ localIndex, configDir: tmp });
    // missing required params → MetricsRpcError(-32602) inside dispatchMetricsRpc
    let caught: unknown;
    try {
      await tryDispatchMetricsRpc(ctx, "metrics.dora", null);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    if (caught instanceof RpcMethodError) {
      expect(caught.rpcCode).toBe(-32602);
    }
  });

  test("metricsRpcSkipped returned when metrics.dora miss path (via unknown method)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-metrics-"));
    const ctx = makeCtx({ localIndex, configDir: tmp });
    // metrics.__bogus__ is not handled by dispatchMetricsRpc → returns miss → metricsRpcSkipped
    const out = await tryDispatchMetricsRpc(ctx, "metrics.__bogus__", {});
    expect(out).toBe(metricsRpcSkipped);
  });
});

// ---------------------------------------------------------------------------
// Preflight RPC — body coverage
// ---------------------------------------------------------------------------
describe("tryDispatchPreflightRpc — body with configDir", () => {
  test("PreflightRpcError from dispatchPreflightRpc remaps to RpcMethodError", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-pre-"));
    const ctx = makeCtx({ localIndex, configDir: tmp });
    // missing required params → PreflightRpcError inside dispatchPreflightRpc
    let caught: unknown;
    try {
      await tryDispatchPreflightRpc(ctx, "deploy.preflight", null);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    if (caught instanceof RpcMethodError) {
      expect(caught.rpcCode).toBe(-32602);
    }
  });

  test("preflightRpcSkipped on unknown deploy.* method (miss path)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-pre-"));
    const ctx = makeCtx({ localIndex, configDir: tmp });
    const out = await tryDispatchPreflightRpc(ctx, "deploy.__bogus__", {});
    expect(out).toBe(preflightRpcSkipped);
  });
});

// ---------------------------------------------------------------------------
// Deployment RPC — body coverage
// ---------------------------------------------------------------------------
describe("tryDispatchDeploymentRpc — body coverage", () => {
  test("DeploymentRpcError from inner dispatch remaps to RpcMethodError", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const badCtx = {
      ...makeCtx({ localIndex }),
      options: {
        ...makeCtx({ localIndex }).options,
        localIndex: {
          getDatabase(): Database {
            throw new DeploymentRpcError(-32602, "deployment fake error");
          },
        } as unknown as LocalIndex,
        vault: createMockVault(),
        version: "test",
        listenPath: "",
      },
    };
    let caught: unknown;
    try {
      await tryDispatchDeploymentRpc(badCtx, "deployment.annotate", {});
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    if (caught instanceof RpcMethodError) {
      expect(caught.rpcCode).toBe(-32602);
    }
  });

  test("non-DeploymentRpcError propagates unchanged", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const badCtx = {
      ...makeCtx({ localIndex }),
      options: {
        ...makeCtx({ localIndex }).options,
        localIndex: {
          getDatabase(): Database {
            throw new Error("raw deployment error");
          },
        } as unknown as LocalIndex,
        vault: createMockVault(),
        version: "test",
        listenPath: "",
      },
    };
    await expect(tryDispatchDeploymentRpc(badCtx, "deployment.annotate", {})).rejects.toThrow(
      "raw deployment error",
    );
  });
});

// ---------------------------------------------------------------------------
// Reindex RPC — error catch
// ---------------------------------------------------------------------------
describe("tryDispatchReindexRpc — error remapping", () => {
  test("ReindexRpcError from inner dispatch is remapped to RpcMethodError", async () => {
    // connector.reindex with missing required params → ReindexRpcError inside dispatchReindexRpc
    const localIndex = new LocalIndex(trackedDb());
    const ctx = makeCtx({ localIndex });
    let caught: unknown;
    try {
      // params missing serviceId → inner ReindexRpcError
      await tryDispatchReindexRpc(ctx, "connector.reindex", { serviceId: "" }, "c1");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
  });
});

// ---------------------------------------------------------------------------
// IndexReembed RPC — error catch
// ---------------------------------------------------------------------------
describe("tryDispatchIndexReembedRpc — error remapping", () => {
  test("index.reembed with valid wiring and missing params → error remapping (inner hits)", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-reembed-"));
    const ctx = makeCtx({ localIndex, dataDir: tmp });
    // index.reembedCancel with unknown jobId → covers dispatch path
    try {
      const out = await tryDispatchIndexReembedRpc(ctx, "index.reembedCancel", {
        jobId: "unknown-job",
      });
      expect(out).toBeDefined();
    } catch (e) {
      expect(e).toBeInstanceOf(RpcMethodError);
    }
  });

  test("miss path for index.reembed with valid wiring covers skip return", async () => {
    // index.reembed itself with valid wiring (we need the dispatch to proceed)
    // With no running job it should still return something or a typed error
    const localIndex = new LocalIndex(trackedDb());
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-reembed2-"));
    const ctx = makeCtx({ localIndex, dataDir: tmp });
    try {
      await tryDispatchIndexReembedRpc(ctx, "index.reembed", {});
    } catch (e) {
      // typed error from the inner dispatcher is fine
      expect(e).toBeInstanceOf(RpcMethodError);
    }
  });
});

// ---------------------------------------------------------------------------
// IndexRegraph RPC — error catch
// ---------------------------------------------------------------------------
describe("tryDispatchIndexRegraphRpc — error remapping", () => {
  test("index.regraph with unexpected params → IndexRegraphRpcError remapped to RpcMethodError", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const ctx = makeCtx({ localIndex });
    let caught: unknown;
    try {
      // index.regraph takes no parameters — a non-empty params object trips the
      // inner IndexRegraphRpcError(-32602), which the dispatcher must remap.
      await tryDispatchIndexRegraphRpc(ctx, "index.regraph", { unexpected: 1 });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    expect((caught as RpcMethodError).rpcCode).toBe(-32602);
  });

  test("index.regraph with valid wiring and no params delegates and returns the hit value", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const ctx = makeCtx({ localIndex });
    const out = await tryDispatchIndexRegraphRpc(ctx, "index.regraph", {});
    expect(out).toMatchObject({ scanned: 0, graphed: 0, skipped: 0 });
  });
});

// ---------------------------------------------------------------------------
// Glossary RPC — skip / hit / error-remapping.
// tryDispatchGlossaryRpc has three branches: (1) ctx.options.glossaryRefresher
// unset → phase4RpcSkipped, (2) a successful dispatch → the "hit" value,
// (3) a GlossaryRpcError thrown by the inner dispatch (e.g. a concurrent-pass
// rejection) → remapped to RpcMethodError carrying the SAME rpcCode. (3) is the
// security-relevant one: it is what turns an internal error into the RPC error
// code a caller actually sees.
// ---------------------------------------------------------------------------
describe("tryDispatchGlossaryRpc — skip / hit / error remapping", () => {
  const SUMMARY = {
    scanned: 0,
    discovered: 0,
    demoted: 0,
    consolidated: 0,
    upgraded: 0,
    vetoed: 0,
    upgradesVetoed: 0,
    vetoedTerms: [] as string[],
    retried: 0,
    llmConfigured: false,
    llmProduced: false,
    aborted: false,
    manualAdded: 0,
    manualRemoved: 0,
    manualSkipped: [] as { entry: string; reason: string }[],
  };

  function fakeGlossaryRefresher(
    over: Partial<NonNullable<ServerCtx["options"]["glossaryRefresher"]>> = {},
  ): NonNullable<ServerCtx["options"]["glossaryRefresher"]> {
    return {
      trigger: () => undefined,
      stop: () => undefined,
      status: () => "idle",
      runNow: () => Promise.resolve(SUMMARY),
      ...over,
    };
  }

  test("glossaryRefresher unset → phase4RpcSkipped", async () => {
    const ctx = makeCtx({});
    const out = await tryDispatchGlossaryRpc(ctx, "glossary.refresh", {});
    expect(out).toBe(phase4RpcSkipped);
  });

  test("glossary.refresh with wiring present → returns the hit { jobId } value", async () => {
    const ctx = makeCtx({ glossaryRefresher: fakeGlossaryRefresher() });
    const out = await tryDispatchGlossaryRpc(ctx, "glossary.refresh", {});
    expect((out as { jobId: string }).jobId).toStartWith("glossary_refresh_");
  });

  test("GlossaryRpcError from a concurrent pass remaps to RpcMethodError with rpcCode -32000", async () => {
    const ctx = makeCtx({
      glossaryRefresher: fakeGlossaryRefresher({ status: () => "running" }),
    });
    let caught: unknown;
    try {
      await tryDispatchGlossaryRpc(ctx, "glossary.refresh", {});
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    expect((caught as RpcMethodError).rpcCode).toBe(-32000);
  });
});

// ---------------------------------------------------------------------------
// Ownership RPC — skip / hit / miss / unrelated method.
// tryDispatchOwnershipRpc has four branches: (1) ctx.options.ownershipRefresher
// unset → phase4RpcSkipped, (2) ownership.refresh with wiring present → the
// "hit" { jobId } value, (3) a recognised-namespace method dispatchOwnershipRpc
// itself misses (e.g. an unknown ownership.* method) → falls through to
// phase4RpcSkipped, (4) a method outside the ownership.* namespace → skipped
// WITHOUT the refresher ever being invoked. Unlike glossary/decisions there is
// no try/catch + <X>RpcError remap here at all (not merely untested) — the sole
// handler always returns { jobId } synchronously and never throws, so there is
// nothing to catch; see the comment on tryDispatchOwnershipRpc itself. The
// async OwnershipRefresherError → ownership.passError path is covered
// separately in ownership-rpc.test.ts.
// ---------------------------------------------------------------------------
describe("tryDispatchOwnershipRpc — skip / hit / unrelated method", () => {
  const OWNERSHIP_SUMMARY = {
    rootsTotal: 1,
    rootsCovered: 1,
    rootsWithRemote: 0,
    filesCovered: 2,
    filesExcluded: 0,
    servicesBound: 0,
    ownersEmitted: 3,
    entitiesReaped: 0,
    durationMs: 5,
  };

  function fakeOwnershipRefresher(
    over: Partial<NonNullable<ServerCtx["options"]["ownershipRefresher"]>> = {},
  ): NonNullable<ServerCtx["options"]["ownershipRefresher"]> {
    return {
      trigger: () => undefined,
      stop: () => undefined,
      run: () => Promise.resolve(OWNERSHIP_SUMMARY),
      ...over,
    };
  }

  test("ownershipRefresher unset → phase4RpcSkipped", async () => {
    const ctx = makeCtx({});
    const out = await tryDispatchOwnershipRpc(ctx, "ownership.refresh", {});
    expect(out).toBe(phase4RpcSkipped);
  });

  test("ownership.refresh with wiring present → returns the hit { jobId } value", async () => {
    const ctx = makeCtx({ ownershipRefresher: fakeOwnershipRefresher() });
    const out = await tryDispatchOwnershipRpc(ctx, "ownership.refresh", {});
    expect((out as { jobId: string }).jobId).toStartWith("ownership_refresh_");
  });

  test("an unrecognised ownership.* method misses inside dispatchOwnershipRpc and falls through", async () => {
    const ctx = makeCtx({ ownershipRefresher: fakeOwnershipRefresher() });
    const out = await tryDispatchOwnershipRpc(ctx, "ownership.nope", {});
    expect(out).toBe(phase4RpcSkipped);
  });

  test("a non-ownership method is skipped without ever invoking the refresher", async () => {
    let touched = false;
    const ctx = makeCtx({
      ownershipRefresher: fakeOwnershipRefresher({
        run: () => {
          touched = true;
          return Promise.resolve(OWNERSHIP_SUMMARY);
        },
      }),
    });
    const out = await tryDispatchOwnershipRpc(ctx, "decisions.refresh", {});
    expect(out).toBe(phase4RpcSkipped);
    expect(touched).toBe(false);
  });
});
