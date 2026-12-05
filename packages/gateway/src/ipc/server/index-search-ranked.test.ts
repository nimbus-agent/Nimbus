import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import type { EmbeddingReadiness } from "../../embedding/embedding-readiness.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { createStreamRegistry } from "../engine-ask-stream.ts";
import type { ServerCtx } from "./context.ts";
import { buildSearchRankedQuery } from "./index-search-ranked.ts";
import { rpcIndexSearchRanked } from "./inline-handlers.ts";
import type { RpcMethodError } from "./rpc-error.ts";

function warming(): EmbeddingReadiness {
  return {
    state: "warming",
    elapsedMs: 0,
    model: "all-MiniLM-L6-v2",
    dims: 384,
    download: null,
    reason: null,
  };
}

function makeCtx(localIndex: LocalIndex, embeddingReadiness?: () => EmbeddingReadiness): ServerCtx {
  return {
    options: {
      listenPath: "",
      vault: createMockVault(),
      version: "0.0.0-test",
      localIndex,
      ...(embeddingReadiness === undefined ? {} : { embeddingReadiness }),
    },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now() - 5_000,
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => {},
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined as never,
    getClientKind: () => "unknown",
    noteUndeclaredAuditRead: () => {},
  };
}

function seeded(): { db: Database; index: LocalIndex } {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  for (const [ext, t] of [
    ["a", 1000],
    ["b", 2000],
    ["c", 3000],
  ] as const) {
    upsertIndexedItem(db, {
      service: "github",
      type: "file",
      externalId: ext,
      title: `ledger ${ext}`,
      modifiedAt: t,
      syncedAt: t,
    });
  }
  return { db, index: new LocalIndex(db) };
}

function codeOf(fn: () => unknown): { code: number; message: string } {
  try {
    fn();
  } catch (e) {
    const err = e as RpcMethodError;
    return { code: err.rpcCode, message: err.message };
  }
  throw new Error("expected a throw");
}

describe("buildSearchRankedQuery — the window", () => {
  test("buildSearchRankedQuery sets sinceMs and untilMs, alone or together, and equal bounds are valid", () => {
    expect(buildSearchRankedQuery({ sinceMs: 5 }).sinceMs).toBe(5);
    expect(buildSearchRankedQuery({ untilMs: 9 }).untilMs).toBe(9);
    const both = buildSearchRankedQuery({ sinceMs: 0, untilMs: 9 });
    expect([both.sinceMs, both.untilMs]).toEqual([0, 9]);
    const eq = buildSearchRankedQuery({ sinceMs: 7, untilMs: 7 });
    expect([eq.sinceMs, eq.untilMs]).toEqual([7, 7]);
  });

  test("absent, undefined and null bounds set no key", () => {
    for (const rec of [
      {},
      { sinceMs: undefined, untilMs: undefined },
      { sinceMs: null, untilMs: null },
    ]) {
      const q = buildSearchRankedQuery(rec);
      expect("sinceMs" in q).toBe(false);
      expect("untilMs" in q).toBe(false);
    }
  });

  test("a negative, fractional, string, boolean or unsafe bound is -32602 naming the key", () => {
    for (const key of ["sinceMs", "untilMs"]) {
      for (const bad of [-1, 1.5, "1", true, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY, {}]) {
        const e = codeOf(() => buildSearchRankedQuery({ [key]: bad }));
        expect(e.code).toBe(-32602);
        expect(e.message).toBe(`index.searchRanked: ${key} must be a non-negative integer`);
      }
    }
  });

  test("untilMs below sinceMs is -32602", () => {
    const e = codeOf(() => buildSearchRankedQuery({ sinceMs: 10, untilMs: 9 }));
    expect(e.code).toBe(-32602);
    expect(e.message).toBe("index.searchRanked: untilMs must be >= sinceMs");
  });

  test("at with sinceMs, with untilMs, or with a malformed sinceMs is -32602 at does not compose, with envelope: true", () => {
    for (const w of [{ sinceMs: 1 }, { untilMs: 1 }, { sinceMs: "1" }]) {
      const e = codeOf(() => buildSearchRankedQuery({ at: "2026-01-01", envelope: true, ...w }));
      expect(e.code).toBe(-32602);
      expect(e.message).toBe("index.searchRanked: at does not compose with sinceMs or untilMs");
    }
  });

  test("at with no window still works as before (envelope required)", () => {
    expect(
      buildSearchRankedQuery({ at: "2026-01-01", envelope: true, sinceMs: null }).atMs,
    ).toBeNumber();
    const e = codeOf(() => buildSearchRankedQuery({ at: "2026-01-01" }));
    expect(e.message).toBe("index.searchRanked: at requires envelope: true");
  });
});

describe("rpcIndexSearchRanked — the window", () => {
  test("a malformed bound is -32602 while the embedding model is warming", async () => {
    const { db, index } = seeded();
    const ctx = makeCtx(index, warming);
    await expect(rpcIndexSearchRanked(ctx, { name: "ledger", sinceMs: -1 })).rejects.toMatchObject({
      rpcCode: -32602,
    });
    await expect(rpcIndexSearchRanked(ctx, { name: "ledger" })).rejects.toMatchObject({
      rpcCode: -32021,
    });
    db.close();
  });

  test("a window narrows the bare array end to end", async () => {
    const { db, index } = seeded();
    const ctx = makeCtx(index);
    const r = (await rpcIndexSearchRanked(ctx, {
      name: "ledger",
      semantic: false,
      sinceMs: 2000,
      untilMs: 2000,
    })) as Array<{ modifiedAt?: number }>;
    expect(r.map((i) => i.modifiedAt)).toEqual([2000]);
    db.close();
  });

  test("a window narrows the envelope, whose keys are unchanged", async () => {
    const { db, index } = seeded();
    const ctx = makeCtx(index);
    const r = (await rpcIndexSearchRanked(ctx, {
      name: "ledger",
      semantic: false,
      envelope: true,
      sinceMs: 2000,
    })) as { items: unknown[] };
    expect(Object.keys(r).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "items",
      "notes",
      "retrieval",
    ]);
    expect(r.items.length).toBe(2);
    db.close();
  });

  test("without a window the handler's answer is unchanged", async () => {
    const { db, index } = seeded();
    const ctx = makeCtx(index);
    const r = (await rpcIndexSearchRanked(ctx, { name: "ledger", semantic: false })) as unknown[];
    expect(r.length).toBe(3);
    db.close();
  });
});
