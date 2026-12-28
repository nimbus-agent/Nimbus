import { describe, expect, test } from "bun:test";

import { freshDb } from "../../../agents/_lib/__fixtures__/deps-seed.ts";
import { DEPS_FORBIDDEN_CLIENT } from "../../deps-rpc.ts";
import type { ClientKind } from "../client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";
import { tryDispatchDepsRpc } from "./deps-rpcs.ts";
import { tryDispatchPhase4Rpc } from "./phase4-router.ts";

function ctxOf(kind: ClientKind, withIndex = true): ServerCtx {
  const db = freshDb();
  return {
    options: withIndex ? { localIndex: { getDatabase: () => db } } : {},
    getClientKind: () => kind,
  } as unknown as ServerCtx;
}

async function errorOf(p: Promise<unknown>): Promise<RpcMethodError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!(e instanceof RpcMethodError)) throw new Error("expected an RpcMethodError");
  return e;
}

describe("tryDispatchDepsRpc", () => {
  test("skips a method outside the namespace, an unknown one in it, and a gateway with no index", async () => {
    expect(await tryDispatchDepsRpc(ctxOf("cli"), "services.list", {}, "c")).toBe(phase4RpcSkipped);
    expect(await tryDispatchDepsRpc(ctxOf("cli"), "deps.nope", {}, "c")).toBe(phase4RpcSkipped);
    expect(
      await tryDispatchDepsRpc(ctxOf("cli", false), "deps.auditHistory", { pkg: "x" }, "c"),
    ).toBe(phase4RpcSkipped);
  });

  test("answers the owner's connection, through the phase-4 router", async () => {
    const out = (await tryDispatchPhase4Rpc(
      ctxOf("editor"),
      "deps.auditHistory",
      { pkg: "lodash" },
      "c",
    )) as { markdown: string };
    expect(out.markdown).toContain("# Version history of lodash");
  });

  test("remaps the domain errors: a foreign kind (-32000) and bad params (-32602)", async () => {
    const forbidden = await errorOf(
      tryDispatchDepsRpc(ctxOf("mcp"), "deps.auditHistory", { pkg: "x" }, "c"),
    );
    expect(forbidden.rpcCode).toBe(-32000);
    expect(forbidden.message).toBe(DEPS_FORBIDDEN_CLIENT);
    const bad = await errorOf(tryDispatchDepsRpc(ctxOf("cli"), "deps.auditHistory", {}, "c"));
    expect(bad.rpcCode).toBe(-32602);
  });

  test("rethrows an error that is not the module's own", async () => {
    const ctx = {
      options: {
        localIndex: {
          getDatabase: () => {
            throw new Error("boom");
          },
        },
      },
      getClientKind: () => "cli",
    } as unknown as ServerCtx;
    await expect(tryDispatchDepsRpc(ctx, "deps.auditHistory", { pkg: "x" }, "c")).rejects.toThrow(
      "boom",
    );
  });
});
