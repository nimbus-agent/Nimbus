import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { setGuardContext } from "../../../guard/guard-context.ts";
import { CURRENT_SCHEMA_VERSION } from "../../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import type { ClientKind } from "../client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";
import { tryDispatchGuardRpc } from "./guard-rpcs.ts";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  setGuardContext({
    salt: new Uint8Array(32).fill(2),
    own: { domains: new Set(), addresses: new Set() },
  });
});

afterEach(() => {
  setGuardContext(undefined);
  db.close();
});

function ctxOf(
  kind: ClientKind,
  localIndex: unknown,
  notes: Array<{ method: string; params: Record<string, unknown> }> = [],
): ServerCtx {
  return {
    options: { localIndex },
    getClientKind: () => kind,
    broadcastNotification: (method: string, params: Record<string, unknown>) =>
      notes.push({ method, params }),
  } as unknown as ServerCtx;
}

const withIndex = (): { getDatabase: () => Database } => ({ getDatabase: () => db });

/** The handler throws synchronously (it is not `async`); the server's caller catches either way. */
async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (e) {
    return e;
  }
  return undefined;
}

describe("tryDispatchGuardRpc", () => {
  test("skips a method outside the namespace and an unknown one in it", async () => {
    const ctx = ctxOf("cli", withIndex());
    expect(await tryDispatchGuardRpc(ctx, "memory.list", {}, "c")).toBe(phase4RpcSkipped);
    expect(await tryDispatchGuardRpc(ctx, "guard.nope", {}, "c")).toBe(phase4RpcSkipped);
  });

  test("answers guard.status on the owner's connection", async () => {
    const out = (await tryDispatchGuardRpc(ctxOf("cli", withIndex()), "guard.status", {}, "c")) as {
      builtAt: number | null;
    };
    expect(out.builtAt).toBeNull();
  });

  test("remaps a domain error for a foreign kind and for a gateway with no index", async () => {
    for (const [kind, index, text] of [
      ["mcp", withIndex(), "ERR_GUARD_FORBIDDEN_CLIENT"],
      ["cli", undefined, "ERR_GUARD_UNAVAILABLE"],
    ] as const) {
      const e = await rejection(() =>
        tryDispatchGuardRpc(ctxOf(kind, index), "guard.status", {}, "c"),
      );
      expect(e).toBeInstanceOf(RpcMethodError);
      expect((e as RpcMethodError).rpcCode).toBe(-32000);
      expect((e as RpcMethodError).message).toContain(text);
    }
    const bad = await rejection(() =>
      tryDispatchGuardRpc(ctxOf("cli", withIndex()), "guard.status", { x: 1 }, "c"),
    );
    expect((bad as RpcMethodError).rpcCode).toBe(-32602);
  });

  test("an error that is not the guard's own passes through unchanged", async () => {
    const boom = new Error("index closed");
    const ctx = ctxOf("cli", {
      getDatabase: () => {
        throw boom;
      },
    });
    expect(await rejection(() => tryDispatchGuardRpc(ctx, "guard.status", {}, "c"))).toBe(boom);
  });

  test("guard.rebuild broadcasts its notifications and shares one job state per gateway", async () => {
    const notes: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ctx = ctxOf("cli", withIndex(), notes);
    const { jobId } = (await tryDispatchGuardRpc(ctx, "guard.rebuild", {}, "c")) as {
      jobId: string;
    };
    // The same gateway (options object) finds the job to cancel; another gateway does not.
    const other = ctxOf("cli", withIndex());
    expect(await tryDispatchGuardRpc(other, "guard.rebuildCancel", { jobId }, "c")).toEqual({
      cancelled: false,
    });
    expect(await tryDispatchGuardRpc(ctx, "guard.rebuildCancel", { jobId }, "c")).toEqual({
      cancelled: true,
    });
    for (let i = 0; i < 400 && !notes.some((n) => n.method === "guard.rebuildDone"); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // The cancel stopped the run: a rebuild that ignored it would report `complete: true`.
    expect(notes.find((n) => n.method === "guard.rebuildDone")?.params).toMatchObject({
      jobId,
      complete: false,
    });
  });
});
