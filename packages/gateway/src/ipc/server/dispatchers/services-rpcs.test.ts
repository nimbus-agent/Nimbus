import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";
import { tryDispatchServicesRpc } from "./services-rpcs.ts";

function ctxOf(withIndex: boolean): ServerCtx {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return {
    options: withIndex ? { localIndex: { getDatabase: () => db } } : {},
  } as unknown as ServerCtx;
}

describe("tryDispatchServicesRpc", () => {
  test("skips a method outside the namespace, an unknown one in it, and a gateway with no index", async () => {
    expect(await tryDispatchServicesRpc(ctxOf(true), "flags.list", {})).toBe(phase4RpcSkipped);
    expect(await tryDispatchServicesRpc(ctxOf(true), "services.nope", {})).toBe(phase4RpcSkipped);
    expect(await tryDispatchServicesRpc(ctxOf(false), "services.list", {})).toBe(phase4RpcSkipped);
  });

  test("answers services.list from the index", async () => {
    expect(await tryDispatchServicesRpc(ctxOf(true), "services.list", {})).toEqual({
      services: [],
      matched: 0,
      notFetched: 0,
    });
  });

  test("a bad parameter is an RpcMethodError carrying -32602", async () => {
    const e = await tryDispatchServicesRpc(ctxOf(true), "services.list", { limit: 0 }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(RpcMethodError);
    expect((e as RpcMethodError).rpcCode).toBe(-32602);
  });

  test("any other error passes through unchanged", async () => {
    const boom = new Error("db gone");
    const ctx = {
      options: {
        localIndex: {
          getDatabase: () => {
            throw boom;
          },
        },
      },
    } as unknown as ServerCtx;
    await expect(tryDispatchServicesRpc(ctx, "services.list", {})).rejects.toBe(boom);
  });
});
