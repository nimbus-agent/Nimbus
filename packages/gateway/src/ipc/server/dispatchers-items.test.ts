import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { LocalIndex } from "../../index/local-index.ts";
import type { TargetedFetchOutcome } from "../../sync/targeted-fetch.ts";
import { createMockVault } from "../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { createStreamRegistry } from "../engine-ask-stream.ts";
import type { ClientKind } from "./client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "./context.ts";
import { tryDispatchItemsRpc } from "./dispatchers.ts";
import { RpcMethodError } from "./rpc-error.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function makeCtx(
  kind: ClientKind,
  extra: Partial<ServerCtx["options"]> = {},
  withIndex = true,
): ServerCtx {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  dbs.push(db);
  return {
    options: {
      listenPath: "",
      vault: createMockVault(),
      version: "test",
      ...(withIndex ? { localIndex: { getDatabase: () => db } as unknown as LocalIndex } : {}),
      ...extra,
    },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification() {},
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => kind,
    noteUndeclaredAuditRead: () => {},
  };
}

describe("tryDispatchItemsRpc", () => {
  test("a cli client's items.fetch reaches fetchItem labelled ipc:cli", async () => {
    const seen: Array<[string, string | undefined]> = [];
    const fetchItem = async (u: string, l?: string): Promise<TargetedFetchOutcome> => {
      seen.push([u, l]);
      return { status: "not_configured" };
    };
    const ctx = makeCtx("cli", { fetchItem });
    const out = await tryDispatchItemsRpc(
      ctx,
      "items.fetch",
      { url: "https://github.com/a/b/pull/1" },
      "c1",
    );
    expect(out).toEqual({ status: "not_configured" });
    expect(seen).toEqual([["https://github.com/a/b/pull/1", "ipc:cli"]]);
  });

  test.each(["unknown", "mcp"] as const)(
    "a %s client's items.fetch is refused with -32000 and never reaches fetchItem",
    async (kind) => {
      let calls = 0;
      const fetchItem = async (): Promise<TargetedFetchOutcome> => {
        calls += 1;
        return { status: "not_configured" };
      };
      const err = await tryDispatchItemsRpc(
        makeCtx(kind, { fetchItem }),
        "items.fetch",
        { url: "https://github.com/a/b/pull/1" },
        "c1",
      ).catch((e) => e);
      expect(err).toBeInstanceOf(RpcMethodError);
      expect((err as RpcMethodError).rpcCode).toBe(-32000);
      expect((err as RpcMethodError).message).toContain("ERR_ITEMS_FETCH_FORBIDDEN_CLIENT");
      expect(calls).toBe(0);
    },
  );

  test("a ui client's items.fetch reaches fetchItem labelled ipc:ui", async () => {
    const seen: Array<string | undefined> = [];
    const fetchItem = async (_u: string, l?: string): Promise<TargetedFetchOutcome> => {
      seen.push(l);
      return { status: "not_configured" };
    };
    await tryDispatchItemsRpc(
      makeCtx("ui", { fetchItem }),
      "items.fetch",
      { url: "https://github.com/a/b/pull/1" },
      "c1",
    );
    expect(seen).toEqual(["ipc:ui"]);
  });

  test("without fetchItem, items.fetch answers -32001", async () => {
    const ctx = makeCtx("cli");
    const err = await tryDispatchItemsRpc(
      ctx,
      "items.fetch",
      { url: "https://github.com/a/b/pull/1" },
      "c1",
    ).catch((e) => e);
    expect(err).toBeInstanceOf(RpcMethodError);
    expect((err as RpcMethodError).rpcCode).toBe(-32001);
  });

  test("items.resolve with {url} answers", async () => {
    const ctx = makeCtx("unknown");
    const out = await tryDispatchItemsRpc(
      ctx,
      "items.resolve",
      { url: "https://github.com/a/b/pull/1" },
      "c1",
    );
    expect(out).not.toBe(phase4RpcSkipped);
    expect(out).toBeDefined();
  });

  test("resolveFetchable reaches the {url} answer", async () => {
    const ctx = makeCtx("unknown", {
      resolveFetchable: async () => (host: string) => host === "github.com",
    });
    const out = await tryDispatchItemsRpc(
      ctx,
      "items.resolve",
      { url: "https://github.com/a/b/pull/1" },
      "c1",
    );
    expect(out).toMatchObject({ found: false, fetchable: true });
  });

  test("an error that is not an ItemsRpcError propagates unchanged", async () => {
    const boom = new Error("fetch blew up");
    const ctx = makeCtx("cli", {
      fetchItem: async (): Promise<TargetedFetchOutcome> => {
        throw boom;
      },
    });
    const err = await tryDispatchItemsRpc(
      ctx,
      "items.fetch",
      { url: "https://github.com/a/b/pull/1" },
      "c1",
    ).catch((e) => e);
    expect(err).toBe(boom);
  });

  test("an unknown items.* method is not consumed", async () => {
    const ctx = makeCtx("cli");
    expect(await tryDispatchItemsRpc(ctx, "items.nope", {}, "c1")).toBe(phase4RpcSkipped);
  });

  test("a non-items method is not consumed", async () => {
    const ctx = makeCtx("cli");
    expect(await tryDispatchItemsRpc(ctx, "index.search", {}, "c1")).toBe(phase4RpcSkipped);
  });

  test("without a local index nothing is consumed", async () => {
    const ctx = makeCtx("cli", {}, false);
    expect(await tryDispatchItemsRpc(ctx, "items.resolve", { url: "x" }, "c1")).toBe(
      phase4RpcSkipped,
    );
  });
});
