/**
 * `tryDispatchFlagsRpc` wiring in `ops-rpcs.ts`: the skip conditions, a served read with and without a config
 * dir, the remap of a domain error to its JSON-RPC code and the re-throw of any other error.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMemoryIndexDb } from "../../../connectors/connector-sync-test-helpers.ts";
import { createMockVault } from "../../../vault/mock.ts";
import { createStreamRegistry } from "../../engine-ask-stream.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";
import { tryDispatchFlagsRpc } from "./ops-rpcs.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

/** A config dir that does not exist: the stale-after-days reader falls back to its default. */
const MISSING_CONFIG_DIR = join(tmpdir(), "nimbus-ops-rpcs-flags-no-such-config-dir");

function ctxOf(opts: { index: boolean; db?: () => Database; configDir?: string }): ServerCtx {
  const db = createMemoryIndexDb();
  dbs.push(db);
  return {
    options: {
      listenPath: "",
      vault: createMockVault(),
      version: "test",
      ...(opts.index ? { localIndex: { getDatabase: opts.db ?? (() => db) } } : {}),
      ...(opts.configDir === undefined ? {} : { configDir: opts.configDir }),
    },
    streamRegistry: createStreamRegistry(),
    getClientKind: () => "cli",
  } as unknown as ServerCtx;
}

describe("tryDispatchFlagsRpc", () => {
  test("another namespace and a missing local index are skipped", async () => {
    expect(await tryDispatchFlagsRpc(ctxOf({ index: true }), "cost.waste", {})).toBe(
      phase4RpcSkipped,
    );
    expect(await tryDispatchFlagsRpc(ctxOf({ index: false }), "flags.list", {})).toBe(
      phase4RpcSkipped,
    );
  });

  test("flags.list answers from an empty index, with and without a config dir", async () => {
    for (const configDir of [undefined, MISSING_CONFIG_DIR]) {
      const out = (await tryDispatchFlagsRpc(
        ctxOf({ index: true, ...(configDir === undefined ? {} : { configDir }) }),
        "flags.list",
        {},
      )) as { flags: unknown[] };
      expect(out.flags).toEqual([]);
    }
  });

  test("a domain error keeps its JSON-RPC code; an unknown flags method is skipped", async () => {
    const e = await tryDispatchFlagsRpc(ctxOf({ index: true }), "flags.list", { limit: 0 }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(RpcMethodError);
    expect((e as RpcMethodError).rpcCode).toBe(-32602);
    expect((e as RpcMethodError).message).toContain("limit must be an integer");
    expect(await tryDispatchFlagsRpc(ctxOf({ index: true }), "flags.nope", {})).toBe(
      phase4RpcSkipped,
    );
  });

  test("any other error is re-thrown as it is", async () => {
    const boom = (): never => {
      throw new Error("boom");
    };
    await expect(
      tryDispatchFlagsRpc(ctxOf({ index: true, db: boom }), "flags.list", {}),
    ).rejects.toThrow("boom");
  });
});
