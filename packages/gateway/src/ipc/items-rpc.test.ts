import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { resolveItemByUrl } from "../index/resolve-by-url.ts";
import type { TargetedFetchOutcome } from "../sync/targeted-fetch.ts";
import { fetchableOrUndefined } from "./_lib/fetchable.ts";
import { dispatchItemsRpc, type ItemsRpcCtx, ItemsRpcError } from "./items-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function seeded(): Database {
  const db = new Database(":memory:");
  dbs.push(db);
  runIndexedSchemaMigrations(db, 112);
  const add = (id: string, type: string, svc: string, url: string, meta: object) =>
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, url, metadata, modified_at, synced_at) VALUES (?, ?, ?, ?, 'T', ?, ?, 1, 1)",
      [id, svc, type, `e-${id}`, url, JSON.stringify(meta)],
    );
  add("p1", "pr", "github", "https://github.com/acme/web/pull/7", {
    repo: "acme/web",
    branch: "main",
    number: 7,
    state: "open",
  });
  add("p2", "pr", "github", "https://github.com/acme/web/pull/8", {
    repo: "acme/web",
    branch: "refs/heads/x",
    number: 8,
    state: "open",
  });
  return db;
}

const ctxFor = (db: Database, extra: Partial<ItemsRpcCtx> = {}): ItemsRpcCtx => ({ db, ...extra });

async function call(
  method: string,
  params: unknown,
  ctx: ItemsRpcCtx,
  kind: ClientKind = "cli",
): Promise<unknown> {
  const out = await dispatchItemsRpc(method, params, ctx, { kind });
  if (out.kind !== "hit") throw new Error("miss");
  return out.value;
}

async function rejects(p: Promise<unknown>): Promise<ItemsRpcError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ItemsRpcError) return e;
    throw e;
  }
  throw new Error("expected a rejection");
}

const BAD: [string, unknown][] = [
  ["non-object", "x"],
  ["array", []],
  ["unknown key", { url: "https://a/b", extra: 1 }],
  ["two forms", { url: "https://a/b", branch: "main", service: "github", repo: "a/b" }],
  ["number+branch", { number: 1, branch: "m", service: "github", repo: "a/b" }],
  ["number+url", { number: 1, url: "https://a/b", service: "github", repo: "a/b" }],
  ["no form", { service: "github" }],
  ["number 0", { service: "github", repo: "a/b", number: 0 }],
  ["number -1", { service: "github", repo: "a/b", number: -1 }],
  ["number 1.5", { service: "github", repo: "a/b", number: 1.5 }],
  ["number string", { service: "github", repo: "a/b", number: "7" }],
  ["empty url", { url: "" }],
  ["whitespace url", { url: "   " }],
  ["long url", { url: `https://a/${"x".repeat(2_048)}` }],
  ["empty repo", { service: "github", repo: "", branch: "m" }],
  ["refs/heads/ only", { service: "github", repo: "a/b", branch: "refs/heads/" }],
  ["refs/heads/ blank", { service: "github", repo: "a/b", branch: "refs/heads/   " }],
  ["pr branch without service", { repo: "a/b", branch: "main" }],
  ["type issue", { service: "github", repo: "a/b", branch: "m", type: "issue" }],
  ["type empty", { service: "github", repo: "a/b", branch: "m", type: "" }],
  ["ci_run number", { service: "github", repo: "a/b", number: 1, type: "ci_run" }],
];

describe("items.resolve", () => {
  for (const [name, params] of BAD) {
    test(`rejects ${name} with -32602`, async () => {
      const e = await rejects(call("items.resolve", params, ctxFor(seeded())));
      expect(e.rpcCode).toBe(-32602);
    });
  }

  test("refs/heads/ is stripped once", async () => {
    const db = seeded();
    const a = (await call(
      "items.resolve",
      { service: "github", repo: "acme/web", branch: "refs/heads/main" },
      ctxFor(db),
    )) as { found: boolean; match?: { id: string } };
    expect(a.found).toBe(true);
    expect(a.match?.id).toBe("p1");
    const b = (await call(
      "items.resolve",
      { service: "github", repo: "acme/web", branch: "refs/heads/refs/heads/x" },
      ctxFor(db),
    )) as { match?: { id: string } };
    expect(b.match?.id).toBe("p2");
  });

  test("ci_run takes service optionally; number form resolves", async () => {
    const db = seeded();
    expect(
      await call("items.resolve", { repo: "acme/web", branch: "main", type: "ci_run" }, ctxFor(db)),
    ).toEqual({ found: false });
    const n = (await call(
      "items.resolve",
      { service: "github", repo: "acme/web", number: 7 },
      ctxFor(db),
    )) as { match?: { id: string } };
    expect(n.match?.id).toBe("p1");
  });

  test("url form returns resolveItemByUrl unchanged", async () => {
    const db = seeded();
    const url = "https://github.com/acme/web/pull/99";
    const host = (h: string) => h === "github.com";
    const got = await call(
      "items.resolve",
      { url },
      ctxFor(db, { resolveFetchable: async () => host }),
    );
    expect(got).toMatchObject({ found: false, fetchable: true });
    expect(got).toEqual(resolveItemByUrl(db, url, { fetchable: host }));
  });

  test("a rejecting resolveFetchable degrades silently", async () => {
    const db = seeded();
    const url = "https://nowhere.example/x";
    const logs = spyOn(console, "error");
    const got = await call(
      "items.resolve",
      { url },
      ctxFor(db, { resolveFetchable: () => Promise.reject(new Error("vault locked")) }),
    );
    expect(got).toEqual(resolveItemByUrl(db, url));
    expect(logs).not.toHaveBeenCalled();
    logs.mockRestore();
  });

  test("resolve is open to every kind", async () => {
    const db = seeded();
    for (const kind of ["cli", "ui", "mcp", "unknown"] as const) {
      const r = (await call(
        "items.resolve",
        { service: "github", repo: "acme/web", number: 7 },
        ctxFor(db),
        kind,
      )) as { found: boolean };
      expect(r.found).toBe(true);
    }
  });

  test("other methods miss", async () => {
    const out = await dispatchItemsRpc("items.nope", {}, ctxFor(seeded()), { kind: "cli" });
    expect(out).toEqual({ kind: "miss" });
  });
});

describe("items.fetch", () => {
  const URL_ = "https://github.com/acme/web/pull/9";

  test("is owner-only, refused before any call", async () => {
    let calls = 0;
    const fetchItem = async (): Promise<TargetedFetchOutcome> => {
      calls++;
      return { status: "rate_limited" };
    };
    for (const kind of ["mcp", "unknown"] as const) {
      const e = await rejects(
        call("items.fetch", { url: URL_ }, ctxFor(seeded(), { fetchItem }), kind),
      );
      expect(e.rpcCode).toBe(-32000);
      expect(e.message.startsWith("ERR_ITEMS_FETCH_FORBIDDEN_CLIENT")).toBe(true);
    }
    expect(calls).toBe(0);
  });

  test("passes ipc:<kind> and returns all six outcomes as results", async () => {
    const outcomes: TargetedFetchOutcome[] = [
      { status: "indexed", itemId: "i" },
      { status: "not_found", reason: "absent" },
      { status: "unsupported_url" },
      { status: "no_targeted_fetch", service: "github" },
      { status: "not_configured", service: "github" },
      { status: "rate_limited" },
    ];
    for (const o of outcomes) {
      const seen: unknown[][] = [];
      const fetchItem = async (...a: [string, string?]): Promise<TargetedFetchOutcome> => {
        seen.push(a);
        return o;
      };
      const r = await call("items.fetch", { url: URL_ }, ctxFor(seeded(), { fetchItem }), "cli");
      expect(r).toBe(o);
      expect(seen).toEqual([[URL_, "ipc:cli"]]);
    }
  });

  test("validates params", async () => {
    const fetchItem = async (): Promise<TargetedFetchOutcome> => ({ status: "rate_limited" });
    const ctx = ctxFor(seeded(), { fetchItem });
    for (const p of ["x", { url: "" }, { url: URL_, x: 1 }, {}]) {
      expect((await rejects(call("items.fetch", p, ctx))).rpcCode).toBe(-32602);
    }
  });

  test("without a wired closure is an unavailable error", async () => {
    const e = await rejects(call("items.fetch", { url: URL_ }, ctxFor(seeded())));
    expect(e.rpcCode).toBe(-32001);
    expect(e.message).toContain("ERR_ITEMS_FETCH_UNAVAILABLE");
  });

  test("a rejecting fetchItem propagates", async () => {
    const boom = new Error("append failed");
    const fetchItem = async (): Promise<TargetedFetchOutcome> => {
      throw boom;
    };
    let caught: unknown;
    try {
      await call("items.fetch", { url: URL_ }, ctxFor(seeded(), { fetchItem }));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(boom);
  });
});

describe("fetchableOrUndefined", () => {
  test("absent, resolved and rejecting", async () => {
    expect(await fetchableOrUndefined(undefined)).toBeUndefined();
    const f = (h: string) => h === "a";
    expect(await fetchableOrUndefined(async () => f)).toBe(f);
    expect(await fetchableOrUndefined(() => Promise.reject(new Error("x")))).toBeUndefined();
  });
});
