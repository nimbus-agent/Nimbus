import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { appendEgressEntry } from "../../egress/egress-ledger.ts";
import { InMemoryDiscoveryProvider } from "../../federation/discovery.ts";
import { PeerPairing } from "../../federation/peer-pairing.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { ChatopsRpcCtx } from "../chatops-rpc.ts";
import type { EgressRpcCtx } from "../egress-rpc.ts";
import type { TribalRpcCtx } from "../tribal-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "./context.ts";
import {
  extractKbPageRef,
  tryDispatchAdminRpc,
  tryDispatchChatopsRpc,
  tryDispatchEgressRpc,
  tryDispatchFederationRpc,
  tryDispatchPolicyRpc,
  tryDispatchPremortemRpc,
  tryDispatchTribalRpc,
} from "./dispatchers.ts";
import { RpcMethodError } from "./rpc-error.ts";
import {
  makeCtx,
  makeDb,
  makePolicyRpcCtx,
  setupDispatchersTests,
  statusReadersFixture,
} from "./testing/dispatchers.test-helpers.ts";

function makeChatopsRpcCtx(overrides: Partial<ChatopsRpcCtx> = {}): ChatopsRpcCtx {
  return {
    status: () => ({ enabled: true, platforms: [] }),
    start: async () => {},
    stop: async () => {},
    isRunning: () => false,
    testParse: (text: string) => ({ kind: "read", query: text }),
    ...overrides,
  };
}

function makeTribalRpcCtx(overrides: Partial<TribalRpcCtx> = {}): TribalRpcCtx {
  return {
    status: () => ({ enabled: true, clusters: 0 }),
    start: async () => {},
    stop: async () => {},
    list: () => [],
    dismiss: async () => {},
    scan: async () => ({ scanned: 0, fired: 0 }),
    capture: async () => ({ ok: true, pageRef: "notion:pg1" }),
    ...overrides,
  };
}

const { openDbs, trackedDb } = setupDispatchersTests();

describe("tryDispatchPolicyRpc", () => {
  test("skips a non-policy method", async () => {
    const { ctx } = makeCtx({ policyRpcCtx: makePolicyRpcCtx() });
    expect(await tryDispatchPolicyRpc(ctx, "engine.ask", {}, "c1")).toBe(phase4RpcSkipped);
  });
  test("skips when policyRpcCtx is not wired", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchPolicyRpc(ctx, "policy.show", {}, "c1")).toBe(phase4RpcSkipped);
  });
  test("dispatches policy.show when the ctx is wired", async () => {
    const { ctx } = makeCtx({ policyRpcCtx: makePolicyRpcCtx() });
    const out = await tryDispatchPolicyRpc(ctx, "policy.show", {}, "c1");
    expect(out).toMatchObject({ org: "acme", signatureValid: true });
  });
  test("routes team.purge through the shared seam (anchor-only fail-closed)", async () => {
    const { ctx } = makeCtx({ policyRpcCtx: makePolicyRpcCtx({ isAnchor: false }) });
    await expect(
      tryDispatchPolicyRpc(ctx, "team.purge", { externalId: "u1" }, "c1"),
    ).rejects.toThrow(/ERR_NOT_PERMITTED/);
  });
  test("an unknown policy.* method falls through to skipped", async () => {
    const { ctx } = makeCtx({ policyRpcCtx: makePolicyRpcCtx() });
    expect(await tryDispatchPolicyRpc(ctx, "policy.__nope__", {}, "c1")).toBe(phase4RpcSkipped);
  });
});

describe("tryDispatchChatopsRpc", () => {
  test("skips a non-chatops method", async () => {
    const { ctx } = makeCtx({ chatopsRpcCtx: makeChatopsRpcCtx() });
    expect(await tryDispatchChatopsRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("skips when chatopsRpcCtx is not wired", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchChatopsRpc(ctx, "chatops.status", {})).toBe(phase4RpcSkipped);
  });
  test("dispatches chatops.status when the ctx is wired", async () => {
    const { ctx } = makeCtx({ chatopsRpcCtx: makeChatopsRpcCtx() });
    const out = await tryDispatchChatopsRpc(ctx, "chatops.status", {});
    expect(out).toMatchObject({ enabled: true, platforms: [] });
  });
  test("an unknown chatops.* method falls through to skipped", async () => {
    const { ctx } = makeCtx({ chatopsRpcCtx: makeChatopsRpcCtx() });
    expect(await tryDispatchChatopsRpc(ctx, "chatops.__nope__", {})).toBe(phase4RpcSkipped);
  });
});

describe("tryDispatchPremortemRpc", () => {
  function fakePremortemRefresher(
    over: Partial<NonNullable<ServerCtx["options"]["premortemRefresher"]>> = {},
  ): NonNullable<ServerCtx["options"]["premortemRefresher"]> {
    return {
      trigger: () => undefined,
      stop: () => undefined,
      runNow: () =>
        Promise.resolve({
          scanned: 0,
          themesWritten: 0,
          demoted: 0,
          prunedEvidence: 0,
          llmCalls: 0,
          noModel: false,
        }),
      ...over,
    };
  }

  test("skips a non-premortem method", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchPremortemRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });

  test(
    "premortem.refresh throws ERR_PREMORTEM_DISABLED (remapped to RpcMethodError) when the " +
      "refresher is unset — unlike decisions/glossary/ownership this dispatcher does NOT skip",
    async () => {
      const { ctx } = makeCtx();
      let caught: unknown;
      try {
        await tryDispatchPremortemRpc(ctx, "premortem.refresh", {});
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(RpcMethodError);
      expect((caught as RpcMethodError).message).toMatch(/ERR_PREMORTEM_DISABLED/);
    },
  );

  test("premortem.refresh with a wired refresher returns the hit value", async () => {
    const { ctx } = makeCtx({ premortemRefresher: fakePremortemRefresher() });
    const out = await tryDispatchPremortemRpc(ctx, "premortem.refresh", {});
    expect(out).toMatchObject({ scanned: 0, themesWritten: 0 });
  });

  test("a non-PremortemRpcError from the refresher propagates unchanged (not wrapped)", async () => {
    const { ctx } = makeCtx({
      premortemRefresher: fakePremortemRefresher({
        runNow: () => Promise.reject(new Error("raw premortem error")),
      }),
    });
    await expect(tryDispatchPremortemRpc(ctx, "premortem.refresh", {})).rejects.toThrow(
      "raw premortem error",
    );
  });

  test(
    "an unrecognised premortem.* method misses inside dispatchPremortemRpc and falls through " +
      "to phase4RpcSkipped (covers the refresher-wired branch without hitting)",
    async () => {
      const { ctx } = makeCtx({ premortemRefresher: fakePremortemRefresher() });
      const out = await tryDispatchPremortemRpc(ctx, "premortem.nope", {});
      expect(out).toBe(phase4RpcSkipped);
    },
  );
});

describe("extractKbPageRef", () => {
  test("reads a top-level id and prefixes by action type", () => {
    expect(extractKbPageRef("notion.knowledge.write", { id: "pg1" })).toBe("notion:pg1");
    expect(extractKbPageRef("confluence.knowledge.write", { id: "99" })).toBe("confluence:99");
  });
  test("unwraps an MCP content-block envelope with JSON text", () => {
    const result = { content: [{ type: "text", text: JSON.stringify({ id: "deep" }) }] };
    expect(extractKbPageRef("notion.knowledge.write", result)).toBe("notion:deep");
  });
  test("returns empty (→ write_failed) when no id is present or input is not an object", () => {
    expect(extractKbPageRef("notion.knowledge.write", { ok: true })).toBe("");
    expect(extractKbPageRef("notion.knowledge.write", null)).toBe("");
    expect(extractKbPageRef("notion.knowledge.write", "nope")).toBe("");
    expect(extractKbPageRef("notion.knowledge.write", { content: [{ text: "not json" }] })).toBe(
      "",
    );
  });
});

describe("tryDispatchTribalRpc", () => {
  test("skips a non-tribal method", async () => {
    const { ctx } = makeCtx({ tribalRpcCtx: makeTribalRpcCtx() });
    expect(await tryDispatchTribalRpc(ctx, "engine.ask", {}, "c1")).toBe(phase4RpcSkipped);
  });
  test("skips when tribalRpcCtx is not wired", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchTribalRpc(ctx, "tribal.status", {}, "c1")).toBe(phase4RpcSkipped);
  });
  test("dispatches tribal.status when the ctx is wired", async () => {
    const { ctx } = makeCtx({ tribalRpcCtx: makeTribalRpcCtx() });
    const out = await tryDispatchTribalRpc(ctx, "tribal.status", {}, "c1");
    expect(out).toMatchObject({ enabled: true, clusters: 0 });
  });
  test("an unknown tribal.* method falls through to skipped", async () => {
    const { ctx } = makeCtx({ tribalRpcCtx: makeTribalRpcCtx() });
    expect(await tryDispatchTribalRpc(ctx, "tribal.__nope__", {}, "c1")).toBe(phase4RpcSkipped);
  });
  test("tribal.capture requires a clusterId", async () => {
    const { ctx } = makeCtx({ tribalRpcCtx: makeTribalRpcCtx() });
    await expect(tryDispatchTribalRpc(ctx, "tribal.capture", {}, "c1")).rejects.toThrow(
      /clusterId/,
    );
  });
  test("tribal.capture with no connector dispatcher rejects the write (fail-closed)", async () => {
    // localIndex/tribalConnectorDispatcher unset → submitAction returns rejected; capture surfaces it.
    const captured: { clusterId: string; target: string | undefined }[] = [];
    const rpc = makeTribalRpcCtx({
      capture: async (clusterId, target, submit) => {
        captured.push({ clusterId, target });
        const r = await submit({ type: "notion.knowledge.write", payload: {} });
        return r.status === "approved"
          ? { ok: true, pageRef: "x" }
          : { ok: false, error: "rejected" };
      },
    });
    const { ctx } = makeCtx({ tribalRpcCtx: rpc });
    const out = await tryDispatchTribalRpc(ctx, "tribal.capture", { clusterId: "k1" }, "c1");
    expect(out).toEqual({ ok: false, error: "rejected" });
    expect(captured).toEqual([{ clusterId: "k1", target: undefined }]);
  });
});

describe("tryDispatchAdminRpc", () => {
  test("skips a non-admin.status method", () => {
    const { ctx } = makeCtx({ statusReaders: statusReadersFixture });
    expect(tryDispatchAdminRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("skips when statusReaders is not wired", () => {
    const { ctx } = makeCtx();
    expect(tryDispatchAdminRpc(ctx, "admin.status", {})).toBe(phase4RpcSkipped);
  });
  test("builds the status snapshot when readers are wired", () => {
    const { ctx } = makeCtx({ statusReaders: statusReadersFixture });
    const out = tryDispatchAdminRpc(ctx, "admin.status", {}) as Record<string, unknown>;
    expect(Array.isArray(out["connectors"])).toBe(true);
    expect(Array.isArray(out["peers"])).toBe(true);
  });
});

describe("tryDispatchFederationRpc team.auditMerged (local stream)", () => {
  test("dispatches team.auditMerged when federation services are wired", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const { ctx } = makeCtx({
      localIndex,
      federationDiscovery: new InMemoryDiscoveryProvider(),
      federationPairing: new PeerPairing(localIndex),
    });
    const out = (await tryDispatchFederationRpc(
      ctx,
      "team.auditMerged",
      { namespace: "ns" },
      "c",
    )) as Record<string, unknown>;
    expect(Array.isArray(out["entries"])).toBe(true);
  });
});

describe("tryDispatchEgressRpc", () => {
  test("skips a non-egress method", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchEgressRpc(ctx, "engine.ask", {}, "c1")).toBe(phase4RpcSkipped);
  });
  test("skips when egressRpcCtx is not wired", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchEgressRpc(ctx, "egress.head", {}, "c1")).toBe(phase4RpcSkipped);
  });
  test("dispatches egress.head when wired", async () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const egressRpcCtx: EgressRpcCtx = {
      db,
      // biome-ignore lint/suspicious/noExplicitAny: test stand-in
      vault: { get: async () => null, set: async () => {} } as any,
      now: () => 1,
      requestPruneApproval: async () => false,
    };
    openDbs.push(db);
    const { ctx } = makeCtx({ egressRpcCtx });
    const out = (await tryDispatchEgressRpc(ctx, "egress.head", {}, "c1")) as { count: number };
    expect(out.count).toBe(0);
  });
  test("egress.prune binds the owner HITL gate — fail-closed deny when no consent session is live", async () => {
    // The base ctx requestPruneApproval would APPROVE; the dispatcher must OVERRIDE it with the
    // I2 gate bound to the calling client. makeCtx's consent has no live writer → the gate rejects
    // (fail-closed) → nothing is pruned. Proves the gate is wired, not the injected default.
    const localIndex = new LocalIndex(makeDb());
    openDbs.push(localIndex.getDatabase());
    appendEgressEntry(localIndex.getDatabase(), {
      timestamp: 10,
      sourceType: "task",
      sourceId: "s",
      destination: "email",
      method: "email.send",
      payloadSummary: "{}",
      hitlStatus: "approved",
      resultStatus: "authorized",
    });
    const egressRpcCtx: EgressRpcCtx = {
      db: localIndex.getDatabase(),
      // biome-ignore lint/suspicious/noExplicitAny: test stand-in
      vault: { get: async () => null, set: async () => {} } as any,
      now: () => 1,
      requestPruneApproval: async () => true, // would approve — but the gate override denies
    };
    const { ctx } = makeCtx({ localIndex, egressRpcCtx });
    const out = (await tryDispatchEgressRpc(ctx, "egress.prune", { beforeTs: 9999 }, "c1")) as {
      approved: boolean;
      prunedCount: number;
    };
    expect(out.approved).toBe(false);
    expect(out.prunedCount).toBe(0);
    const count = (
      localIndex.getDatabase().query("SELECT COUNT(*) as c FROM egress_ledger").get() as {
        c: number;
      }
    ).c;
    expect(count).toBe(1);
  });
});
