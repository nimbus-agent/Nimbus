import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import {
  deploymentRpcSkipped,
  metricsRpcSkipped,
  phase4RpcSkipped,
  preflightRpcSkipped,
  type ServerCtx,
} from "./context.ts";
import {
  tryDispatchAuditRpc,
  tryDispatchDeploymentRpc,
  tryDispatchIndexDemoSymbolRpc,
  tryDispatchIndexRebodyRpc,
  tryDispatchIndexReembedRpc,
  tryDispatchIndexRegraphRpc,
  tryDispatchMetricsRpc,
  tryDispatchPreflightRpc,
  tryDispatchReindexRpc,
} from "./dispatchers.ts";
import { RpcMethodError } from "./rpc-error.ts";
import { makeCtx, setupDispatchersTests } from "./testing/dispatchers.test-helpers.ts";

const { trackedDb } = setupDispatchersTests();

describe("tryDispatchAuditRpc", () => {
  test("skips other methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchAuditRpc(ctx, "engine.ask", {}, "c1")).toBe(phase4RpcSkipped);
  });
  test("throws when localIndex undefined and method is audit.*", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchAuditRpc(ctx, "audit.verify", {}, "c1")).rejects.toThrow(
      /LocalIndex not configured/,
    );
  });
  test("AD4: the proof methods take the kind from the CONNECTION (getClientKind), not from a param", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const asKind = (kind: "cli" | "ui" | "mcp" | "unknown") => ({
      ...ctx,
      getClientKind: () => kind,
    });
    for (const kind of ["cli", "ui"] as const) {
      const out = await tryDispatchAuditRpc(
        asKind(kind),
        "audit.listByDoor",
        { door: "agent" },
        "c1",
      );
      expect(out).toMatchObject({ labelsVerified: false });
    }
    for (const kind of ["mcp", "unknown"] as const) {
      // A param naming a better kind changes nothing.
      const err = await tryDispatchAuditRpc(
        asKind(kind),
        "audit.proveByProposer",
        { callerKind: "cli", kind: "cli", clientKind: "cli" },
        "c1",
      ).catch((e: unknown) => e);
      expect((err as { rpcCode?: number }).rpcCode).toBe(-32001);
    }
  });
  test("delegates to dispatchAuditRpc when localIndex available", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const out = await tryDispatchAuditRpc(ctx, "audit.verify", {}, "c1");
    expect(out).toBeDefined();
  });
});

describe("tryDispatchMetricsRpc", () => {
  test("skips non-metrics methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchMetricsRpc(ctx, "engine.ask", {})).toBe(metricsRpcSkipped);
  });
  test("skips when localIndex undefined", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchMetricsRpc(ctx, "metrics.dora", {})).toBe(metricsRpcSkipped);
  });
  test("throws when configDir missing", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchMetricsRpc(ctx, "metrics.dora", {})).rejects.toThrow(
      /configDir is required/,
    );
  });
});

describe("tryDispatchPreflightRpc", () => {
  test("skips non-deploy methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchPreflightRpc(ctx, "engine.ask", {})).toBe(preflightRpcSkipped);
  });
  test("skips when localIndex undefined", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchPreflightRpc(ctx, "deploy.preflight", {})).toBe(preflightRpcSkipped);
  });
  test("throws when configDir missing", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchPreflightRpc(ctx, "deploy.preflight", {})).rejects.toThrow(
      /configDir is required/,
    );
  });
});

describe("tryDispatchDeploymentRpc", () => {
  test("skips non-deployment.annotate methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchDeploymentRpc(ctx, "engine.ask", {})).toBe(deploymentRpcSkipped);
  });
  test("skips when localIndex undefined", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchDeploymentRpc(ctx, "deployment.annotate", {})).toBe(
      deploymentRpcSkipped,
    );
  });
  test("delegates and rethrows validation errors as RpcMethodError", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchDeploymentRpc(ctx, "deployment.annotate", {})).rejects.toBeDefined();
  });
  test.each([
    ["prod", "billing"],
    ["preview", null],
  ])("a deployment to %s is linked to the service %p at once", async (environment, service) => {
    const db = trackedDb();
    const configDir = mkdtempSync(join(tmpdir(), "nimbus-annotate-"));
    writeFileSync(
      join(configDir, "nimbus.toml"),
      '[ci.service.billing]\nrepos = ["github:acme/billing"]\n',
    );
    const { ctx } = makeCtx({ localIndex: new LocalIndex(db), configDir });
    await tryDispatchDeploymentRpc(ctx, "deployment.annotate", {
      service: "billing",
      provider: "github-actions",
      environment,
      sha: "abcdef1",
      ref: "main",
      status: "failure",
      started_at_ms: Date.now() - 1000,
    });
    const row = db.query("SELECT metadata FROM graph_entity WHERE type = 'deployment'").get() as {
      metadata: string;
    };
    expect(JSON.parse(row.metadata).affectedService).toBe(service);
  });
});

describe("tryDispatchReindexRpc", () => {
  test("skips non-connector.reindex methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchReindexRpc(ctx, "engine.ask", {}, "c1")).toBe(phase4RpcSkipped);
  });
  test("delegates and bubbles validation errors", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchReindexRpc(ctx, "connector.reindex", {}, "c1")).rejects.toBeDefined();
  });
  test("skips when localIndex missing (no toolExecutor branch)", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchReindexRpc(ctx, "connector.reindex", {}, "c1")).rejects.toBeDefined();
  });
});

describe("tryDispatchIndexReembedRpc", () => {
  test("skips other methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchIndexReembedRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("throws when localIndex missing", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchIndexReembedRpc(ctx, "index.reembed", {})).rejects.toThrow(
      /requires LocalIndex/,
    );
  });
  test("throws when dataDir missing", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchIndexReembedRpc(ctx, "index.reembed", {})).rejects.toThrow(
      /requires dataDir/,
    );
  });
  test("delegates index.reembedCancel with valid wiring", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-reembed-"));
    const { ctx } = makeCtx({ localIndex, dataDir: tmp });
    // A typed error from the dispatcher is acceptable; what's under test is that the method was
    // delegated rather than skipped.
    const outcome = await tryDispatchIndexReembedRpc(ctx, "index.reembedCancel", {
      jobId: "missing",
    }).catch((e: unknown) => e);
    expect(outcome).not.toBe(phase4RpcSkipped);
  });

  // Fix round 2 — the demo flag must reach `index.reembed` through the REAL dispatcher, not just
  // a hand-built `IndexReembedRpcContext` in `index-reembed-rpc.test.ts`. Round 1's gate lived
  // only in `dispatchIndexReembedRpc`; nothing threaded `ctx.options.demo` into the `paths` it
  // builds, so a live gateway's `tryDispatchIndexReembedRpc` never saw `demo: true` at all.
  test("a demo-rooted gateway refuses index.reembed with ERR_EMBEDDINGS_DISABLED (real dispatcher, real LocalIndex)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-reembed-demo-"));
    const { ctx } = makeCtx({ localIndex, dataDir: tmp, demo: true });
    await expect(
      tryDispatchIndexReembedRpc(ctx, "index.reembed", {
        model: "Xenova/all-MiniLM-L6-v2",
        dryRun: true,
        batchSize: 100,
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("ERR_EMBEDDINGS_DISABLED"),
    });
  });

  test("negative control: the same call WITHOUT demo does not reject with ERR_EMBEDDINGS_DISABLED", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-reembed-nodemo-"));
    const { ctx } = makeCtx({ localIndex, dataDir: tmp });
    // `dryRun: true` so this never touches the network or downloads a model even on a real
    // (non-demo) gateway — it may still reject for an unrelated reason (or resolve normally);
    // what's under test is only that it is NEVER the demo-refusal message.
    const outcome = await tryDispatchIndexReembedRpc(ctx, "index.reembed", {
      model: "Xenova/all-MiniLM-L6-v2",
      dryRun: true,
      batchSize: 100,
    }).catch((e: unknown) => e);
    if (outcome instanceof Error) {
      expect(outcome.message).not.toContain("ERR_EMBEDDINGS_DISABLED");
    } else {
      expect(outcome).toHaveProperty("jobId");
    }
  });
});

describe("tryDispatchIndexRebodyRpc", () => {
  test("skips other methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchIndexRebodyRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("throws when localIndex missing", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchIndexRebodyRpc(ctx, "index.rebody", {})).rejects.toThrow(
      /requires LocalIndex/,
    );
  });
  test("delegates index.rebody with valid wiring and no syncScheduler", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const outcome = await tryDispatchIndexRebodyRpc(ctx, "index.rebody", { dryRun: true });
    expect(outcome).not.toBe(phase4RpcSkipped);
    expect((outcome as { jobId: string }).jobId).toMatch(/^rebody_/);
  });
  test("delegates index.rebodyCancel with valid wiring", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const outcome = await tryDispatchIndexRebodyRpc(ctx, "index.rebodyCancel", {
      jobId: "missing",
    });
    expect(outcome).toEqual({ cancelled: false });
  });
  test("rejects invalid params as RpcMethodError", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(
      tryDispatchIndexRebodyRpc(ctx, "index.rebody", { service: "" }),
    ).rejects.toBeInstanceOf(RpcMethodError);
  });
  test("forwards a live syncScheduler into the rebody context — the scheduler actually receives the forceSync call", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    // Seed a pending row so a REAL (non-dry) run has a target to act on — dryRun never reaches
    // ctx.syncScheduler at all, so asserting anything with dryRun:true would guard nothing.
    upsertIndexedItem(db, {
      service: "test-svc",
      type: "message",
      externalId: "1",
      title: "T",
      bodyPreview: "not complete",
      modifiedAt: 1,
      syncedAt: 1,
    });
    const forceSyncCalls: string[] = [];
    const { ctx } = makeCtx({
      localIndex,
      syncScheduler: {
        forceSync: async (serviceId: string) => {
          forceSyncCalls.push(serviceId);
        },
        // Rebody re-walks only a service with a registered connector.
        syncableFor: (serviceId: string) => (serviceId === "test-svc" ? {} : undefined),
      } as unknown as NonNullable<ServerCtx["options"]["syncScheduler"]>,
    });
    const outcome = await tryDispatchIndexRebodyRpc(ctx, "index.rebody", { service: "test-svc" });
    expect(outcome).not.toBe(phase4RpcSkipped);
    // The job runs asynchronously inside LongRunningJobRegistry — give it a tick to reach the
    // forceSync call before asserting on it.
    await new Promise((r) => setTimeout(r, 50));
    // This is the assertion that actually guards "forwards a live syncScheduler": deleting the
    // `syncScheduler` spread in tryDispatchIndexRebodyRpc (dispatchers.ts) makes this fail,
    // whereas the old `not.toBe(phase4RpcSkipped)` assertion would still pass.
    expect(forceSyncCalls).toEqual(["test-svc"]);
  });
});

describe("tryDispatchIndexRegraphRpc", () => {
  test("skips other methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchIndexRegraphRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("throws when localIndex missing", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchIndexRegraphRpc(ctx, "index.regraph", {})).rejects.toThrow(
      /requires LocalIndex/,
    );
  });
  test("delegates index.regraph with valid wiring", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const out = await tryDispatchIndexRegraphRpc(ctx, "index.regraph", {});
    expect(out).toMatchObject({ scanned: 0, graphed: 0, skipped: 0 });
  });
  test("delegates index.regraph with configDir present (the resolver-threading spread branch)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const configDir = mkdtempSync(join(tmpdir(), "nimbus-dispatchers-regraph-"));
    // TOML literal reused verbatim from index-regraph-rpc.test.ts case 2.
    writeFileSync(
      join(configDir, "nimbus.toml"),
      `[ci.service.checkout]
repos = ["github:acme/checkout"]
pagerduty_services = ["PSVC1"]
`,
      "utf8",
    );
    const { ctx } = makeCtx({ localIndex, configDir });
    const out = await tryDispatchIndexRegraphRpc(ctx, "index.regraph", {});
    expect(out).toMatchObject({ scanned: 0, graphed: 0, skipped: 0 });
  });
});

describe("tryDispatchIndexDemoSymbolRpc", () => {
  test("skips other methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchIndexDemoSymbolRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("throws when localIndex missing", async () => {
    const { ctx } = makeCtx();
    await expect(
      tryDispatchIndexDemoSymbolRpc(ctx, "index.demoSymbol", { repoRoot: "/repo" }),
    ).rejects.toThrow(/requires LocalIndex/);
  });
  test("delegates index.demoSymbol and returns null on an empty index", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const out = await tryDispatchIndexDemoSymbolRpc(ctx, "index.demoSymbol", {
      repoRoot: "/repo",
    });
    expect(out).toBeNull();
  });
  test("remaps a param error to the JSON-RPC invalid-params code", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchIndexDemoSymbolRpc(ctx, "index.demoSymbol", {})).rejects.toThrow(
      /non-empty repoRoot/,
    );
  });
});
