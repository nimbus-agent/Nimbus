import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import {
  assertModelUsable,
  buildCandidateSql,
  IndexReembedRpcError,
  parseReembedParams,
  resolveEmbedder,
} from "./index-reembed-rpc.ts";
import { freshCtx } from "./testing/index-reembed-rpc.test-helpers.ts";

describe("parseReembedParams", () => {
  test("null params throws (branch: params === null)", () => {
    // Covers line=53 block=2 branch=0: Array.isArray arm — actually the null/non-object arm
    expect(() => parseReembedParams(null)).toThrow(IndexReembedRpcError);
  });

  test("array params throws (block=2 branch=0: Array.isArray is true)", () => {
    // Covers line=53 block=2 branch=0
    expect(() => parseReembedParams([])).toThrow(IndexReembedRpcError);
  });

  test("primitive params throws", () => {
    expect(() => parseReembedParams("string")).toThrow(IndexReembedRpcError);
    expect(() => parseReembedParams(42)).toThrow(IndexReembedRpcError);
  });

  test("service not a string is ignored (line=65 block=8 branch=0: typeof check false)", () => {
    // Covers line=65 block=8 branch=0: service field is not a string
    const result = parseReembedParams({ model: "local", service: 123 });
    expect(result.service).toBeUndefined();
  });

  test("service empty string is ignored (line=65 block=9 branch=1: service === '')", () => {
    // Covers line=65 block=9 branch=1: service IS string but IS ""
    const result = parseReembedParams({ model: "local", service: "" });
    expect(result.service).toBeUndefined();
  });

  test("limit NaN is ignored (line=69 block=11 branch=1: Number.isFinite false)", () => {
    // Covers line=69 block=11 branch=1: rawLimit is number but not finite
    const result = parseReembedParams({ model: "local", limit: Number.NaN });
    expect(result.limit).toBeUndefined();
  });

  test("limit zero is ignored (line=69 block=11 branch=2: rawLimit > 0 false)", () => {
    // Covers line=69 block=11 branch=2: rawLimit is finite but <= 0
    const result = parseReembedParams({ model: "local", limit: 0 });
    expect(result.limit).toBeUndefined();
  });

  test("limit negative is ignored", () => {
    const result = parseReembedParams({ model: "local", limit: -5 });
    expect(result.limit).toBeUndefined();
  });

  test("limit as string is ignored (line=69 block=10 branch=0: typeof rawLimit !== 'number')", () => {
    // Covers line=69 block=10 branch=0: rawLimit is not a number
    const result = parseReembedParams({ model: "local", limit: "10" });
    expect(result.limit).toBeUndefined();
  });

  test("batchSize not a number is ignored (line=72 block=12 branch=1)", () => {
    // Covers line=72 block=12 branch=1: typeof rec["batchSize"] !== "number"
    const result = parseReembedParams({ model: "local", batchSize: "50" });
    expect(result.batchSize).toBeUndefined();
  });

  test("valid positive limit is accepted", () => {
    const result = parseReembedParams({ model: "local", limit: 10 });
    expect(result.limit).toBe(10);
  });

  test("valid batchSize is accepted", () => {
    const result = parseReembedParams({ model: "local", batchSize: 32 });
    expect(result.batchSize).toBe(32);
  });
});

describe("buildCandidateSql", () => {
  test("service filter appends AND clause (line=115 block=21 branch=0: service defined)", () => {
    // Covers line=115 block=21 branch=0: p.service !== undefined is TRUE
    const { sql, params } = buildCandidateSql({ model: "local", service: "github" });
    expect(sql).toContain("AND i.service = ?");
    expect(params).toContain("github");
  });

  test("itemType with colon appends service:type filter (line=120 block=23 branch=0: includes(':') true)", () => {
    // Covers line=120 block=23 branch=0: p.itemType.includes(':') is TRUE
    const { sql, params } = buildCandidateSql({ model: "local", itemType: "github:issue" });
    expect(sql).toContain("(i.service || ':' || i.type) = ?");
    expect(params).toContain("github:issue");
  });

  test("itemType without colon appends type filter", () => {
    const { sql, params } = buildCandidateSql({ model: "local", itemType: "issue" });
    expect(sql).toContain("AND i.type = ?");
    expect(params).toContain("issue");
  });

  test("limit appends LIMIT clause (line=129 block=24 branch=0: p.limit defined)", () => {
    // Covers line=129 block=24 branch=0: p.limit !== undefined is TRUE
    const { sql, params } = buildCandidateSql({ model: "local", limit: 5 });
    expect(sql).toContain("LIMIT ?");
    expect(params).toContain(5);
  });

  test("no optional fields produces base sql only", () => {
    const { sql, params } = buildCandidateSql({ model: "local" });
    expect(sql).not.toContain("AND i.service");
    expect(sql).not.toContain("AND i.type = ?");
    expect(sql).not.toContain("LIMIT");
    // The name that stored chunks carry, or every item would be selected each time.
    expect(params).toEqual(["Xenova/all-MiniLM-L6-v2"]);
  });
});

describe("assertModelUsable", () => {
  let savedKey: string | undefined;

  beforeEach(() => {
    savedKey = process.env["OPENAI_API_KEY"];
    delete process.env["OPENAI_API_KEY"];
  });

  afterEach(() => {
    if (savedKey !== undefined) {
      process.env["OPENAI_API_KEY"] = savedKey;
    } else {
      delete process.env["OPENAI_API_KEY"];
    }
  });

  test("openai: with env key passes (line=139 block=27 branch=1: envKey !== '')", async () => {
    // Covers line=139 block=27 branch=1: envKey is non-empty, skips vault check
    const { ctx } = freshCtx();
    process.env["OPENAI_API_KEY"] = "sk-test-env-key";
    await expect(
      assertModelUsable({ model: "openai:text-embedding-3-small" }, ctx),
    ).resolves.toBeUndefined();
  });

  test("openai: with vault key passes (line=141 block=28 branch=0 and line=142 block=29 branch=1)", async () => {
    // Covers line=141 block=28 branch=0: typeof v === "string" is TRUE
    // Covers line=142 block=29 branch=1: vaultKey !== "" → no throw
    const { ctx } = freshCtx();
    await ctx.vault.set("openai.api_key", "sk-vault-key");
    await expect(
      assertModelUsable({ model: "openai:text-embedding-3-small" }, ctx),
    ).resolves.toBeUndefined();
  });

  test("openai: vault returns null throws (existing coverage path — no env, no vault)", async () => {
    const { ctx } = freshCtx();
    await expect(
      assertModelUsable({ model: "openai:text-embedding-3-small" }, ctx),
    ).rejects.toBeInstanceOf(IndexReembedRpcError);
  });

  test("unknown model throws (line=149 block=30 branch=0: model not in supported list)", async () => {
    // Covers line=149 block=30 branch=0: neither Xenova nor local → throw
    const { ctx } = freshCtx();
    await expect(assertModelUsable({ model: "unknown-model" }, ctx)).rejects.toBeInstanceOf(
      IndexReembedRpcError,
    );
  });

  test("Xenova model passes (line=149 block=31 branch=1: model === Xenova → no throw)", async () => {
    // Covers line=149 block=31 branch=1: model is Xenova → else-if body skipped
    const { ctx } = freshCtx();
    await expect(
      assertModelUsable({ model: "Xenova/all-MiniLM-L6-v2" }, ctx),
    ).resolves.toBeUndefined();
  });

  test("local model passes", async () => {
    const { ctx } = freshCtx();
    await expect(assertModelUsable({ model: "local" }, ctx)).resolves.toBeUndefined();
  });
});

describe("resolveEmbedder", () => {
  let savedKey: string | undefined;

  beforeEach(() => {
    savedKey = process.env["OPENAI_API_KEY"];
    delete process.env["OPENAI_API_KEY"];
  });

  afterEach(() => {
    if (savedKey !== undefined) {
      process.env["OPENAI_API_KEY"] = savedKey;
    } else {
      delete process.env["OPENAI_API_KEY"];
    }
  });

  test("openai: with env key returns embedder (line=82 branch=0 true; line=85 branch=1 envKey!='')", async () => {
    // Covers line=82 block=14 branch=0: model.startsWith("openai:") is TRUE
    // Covers line=83 block=15 branch=1: processEnvGet returns defined value → trim() path
    // Covers line=85 block=16 branch=1: apiKey !== "" → skip vault lookup
    // Covers line=89 block=18 branch=1: apiKey !== "" → no throw
    const { ctx } = freshCtx();
    process.env["OPENAI_API_KEY"] = "sk-env-key";
    const embedder = await resolveEmbedder("openai:text-embedding-3-small", ctx);
    expect(embedder.model).toBe("openai:text-embedding-3-small");
    expect(embedder.dims).toBe(1536);
  });

  test("openai: with vault key returns embedder (line=85 branch=0 apiKey==''; line=87 branch=0 v is string; line=89 branch=1 key found)", async () => {
    // Covers line=85 block=16 branch=0: apiKey === "" → enters vault lookup
    // Covers line=87 block=17 branch=0: typeof v === "string" is TRUE → apiKey = v.trim()
    // Covers line=89 block=18 branch=1: apiKey !== "" after vault → no throw
    const { ctx } = freshCtx();
    await ctx.vault.set("openai.api_key", "sk-vault-key");
    const embedder = await resolveEmbedder("openai:text-embedding-3-small", ctx);
    expect(embedder.model).toBe("openai:text-embedding-3-small");
  });

  test("openai: vault returns null and no env → throws (line=87 branch=1 v not string; line=89 branch=0 throw)", async () => {
    // Covers line=87 block=17 branch=1: vault returns null → apiKey stays ""
    // Covers line=89 block=18 branch=0: apiKey === "" → throw
    const { ctx } = freshCtx();
    await expect(resolveEmbedder("openai:text-embedding-3-small", ctx)).rejects.toBeInstanceOf(
      IndexReembedRpcError,
    );
  });

  test("openai: env key undefined triggers vault lookup (line=83 branch=0: processEnvGet returns undefined)", async () => {
    // Covers line=83 block=15 branch=0: processEnvGet returns undefined → ?? '' gives ''
    // (OPENAI_API_KEY deleted in beforeEach)
    const { ctx } = freshCtx();
    await ctx.vault.set("openai.api_key", "sk-vault-only");
    const embedder = await resolveEmbedder("openai:text-embedding-3-small", ctx);
    expect(embedder.dims).toBe(1536);
  });

  test("unsupported model throws (line=82 branch=1 false; line=98 block=20 branch=1 false)", async () => {
    // Covers line=82 block=14 branch=1: model.startsWith("openai:") is FALSE
    // Covers line=98 block=20 branch=1: neither Xenova nor local → throw
    const { ctx } = freshCtx();
    await expect(resolveEmbedder("unsupported-model", ctx)).rejects.toBeInstanceOf(
      IndexReembedRpcError,
    );
  });
});

describe("buildCandidateSql - excluded types (FinOps cost rows)", () => {
  function candidates(params: Parameters<typeof buildCandidateSql>[0]): string[] {
    const { db } = freshCtx();
    const now = Date.now();
    for (const [service, type, ext] of [
      ["vantage", "cost_allocation", "c1"],
      ["vantage", "cost_recommendation", "r1"],
      ["slack", "message", "m1"],
    ] as const) {
      upsertIndexedItem(db, {
        service,
        type,
        externalId: ext,
        title: ext,
        modifiedAt: now,
        syncedAt: now,
      });
    }
    const { sql, params: bound } = buildCandidateSql(params);
    const rows = db.query(sql).all(...bound) as { id: string }[];
    db.close();
    return rows.map((r) => r.id).sort();
  }

  test("never selects a cost_allocation row, with and without filters", () => {
    expect(candidates({ model: "local" })).toEqual(["slack:m1", "vantage:r1"]);
    expect(candidates({ model: "local", service: "vantage" })).toEqual(["vantage:r1"]);
    expect(candidates({ model: "local", itemType: "vantage:cost_allocation" })).toEqual([]);
    expect(candidates({ model: "local", itemType: "cost_allocation" })).toEqual([]);
  });
});

describe("buildCandidateSql - a remote model never gets cost_recommendation", () => {
  test("openai: excludes it, local does not", () => {
    expect(buildCandidateSql({ model: "openai:text-embedding-3-small" }).sql).toContain(
      "NOT IN ('cost_allocation', 'dag_run', 'job_run', 'flow_run', 'cost_recommendation')",
    );
    expect(buildCandidateSql({ model: "local" }).sql).not.toContain("'cost_recommendation'");
  });
});
