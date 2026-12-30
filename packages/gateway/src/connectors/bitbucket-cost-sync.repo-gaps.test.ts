// The Bitbucket Pipelines sync over the REAL capabilities, store and index; only Bitbucket is faked (an injected
// fetch). Response bodies are DOCUMENTATION-SHAPED (Atlassian's OpenAPI spec), not recorded live responses.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";

import type { NimbusCostBitbucketConfig } from "../config/cost-bitbucket-toml.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { BITBUCKET_COST_GAPS } from "./bitbucket-cost-fetch.ts";
import { createBitbucketCostSyncable } from "./bitbucket-cost-sync.ts";
import type { fetchSameOriginOnly } from "./same-origin-fetch.ts";

const NOW = Date.UTC(2026, 10, 20, 9); // 2026-11-20, past the restatement window
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.bitbucket_billing;

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("bitbucket.email", "me@acme.test");
  await vault.set("bitbucket.api_token", "tok-secret");
});
afterEach(() => db.close());

function ctx(limiter = new ProviderRateLimiter()): SyncContext {
  upsertSchedulerRegistration(db, "bitbucket_billing", DAY, Date.now(), false);
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "bitbucket_billing"),
    logger: pino({ level: "silent" }),
    rateLimiter: limiter,
    depth: "full",
  } as SyncContext;
}

type Call = { url: string; headers: Record<string, string> };
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

function fakeBitbucket(respond: (url: URL) => Reply) {
  const calls: Call[] = [];
  const fetch = (async (input: string, init?: RequestInit) => {
    calls.push({ url: input, headers: (init?.headers ?? {}) as Record<string, string> });
    const r = respond(new URL(input));
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), {
      status: r.status,
      headers: r.headers ?? {},
    });
  }) as unknown as typeof fetchSameOriginOnly;
  return { calls, fetch };
}

type Repo = { uuid: string; full_name: string };
const web: Repo = { uuid: "{r-web}", full_name: "acme/web" };
const api: Repo = { uuid: "{r-api}", full_name: "acme/api" };

const pipe = (uuid: string, completed: string, seconds: number, created = completed) => ({
  uuid,
  build_number: 1,
  created_on: created,
  completed_on: completed,
  build_seconds_used: seconds,
});

/** A Bitbucket fake: `repos` per workspace and `pipelines` per repo full name, each served `size` rows a page. */
function bitbucket(
  data: {
    repos?: Record<string, Repo[]>;
    pipelines?: Record<string, unknown[]>;
    missing?: string[];
    denied?: string[];
  },
  size = 100,
) {
  return fakeBitbucket((url) => {
    expect(url.origin).toBe("https://api.bitbucket.org");
    const parts = url.pathname.replace("/2.0/repositories/", "").split("/");
    const all: unknown[] | undefined =
      parts.length === 1
        ? data.repos?.[parts[0] ?? ""]
        : data.pipelines?.[`${parts[0]}/${parts[1]}`];
    if (data.denied?.includes(`${parts[0]}/${parts[1]}`) === true) return { status: 403 };
    if (all === undefined || data.missing?.includes(`${parts[0]}/${parts[1]}`) === true) {
      return { status: 404 };
    }
    const page = Number(url.searchParams.get("page") ?? "1");
    const values = all.slice((page - 1) * size, page * size);
    const next = page * size < all.length ? new URL(url) : null;
    next?.searchParams.set("page", String(page + 1));
    return {
      status: 200,
      body: { values, pagelen: size, ...(next ? { next: next.toString() } : {}) },
    };
  });
}

const cfg = (over: Partial<NimbusCostBitbucketConfig> = {}): NimbusCostBitbucketConfig => ({
  workspaces: ["acme"],
  ratePerMinute: null,
  currency: "USD",
  sizeRates: [],
  ...over,
});

async function sync(
  bb: { fetch: typeof fetchSameOriginOnly },
  config: NimbusCostBitbucketConfig,
  cursor: string | null = null,
  now = NOW,
  extra: { apiRoot?: string; maxPipelinePages?: number } = {},
) {
  return createBitbucketCostSyncable({
    bitbucket: () => config,
    now: () => now,
    fetch: bb.fetch,
    ...extra,
  }).sync(ctx(), cursor);
}

const stored = () =>
  readCostLines(db, { fromDay: "2026-01-01", toDay: "2026-12-31" })
    .map(
      (l) =>
        [
          l.subAccountName ?? l.subAccountId,
          l.chargeDay,
          l.consumedQuantity,
          l.billedCost,
          l.priced,
        ] as const,
    )
    .sort();

const gaps = (r: { cursor?: string | null }) => decodeCostSyncCursor(PREFIX, r.cursor ?? null).gaps;
const pending = (r: { cursor?: string | null }) =>
  decodeCostSyncCursor(PREFIX, r.cursor ?? null).pending["acme"];

const D1 = "2026-11-02T10:00:00.000000+00:00";
const D2 = "2026-11-03T10:00:00.000000+00:00";

describe("bitbucket_billing sync: one repository incomplete", () => {
  const recent = Array.from({ length: 4 }, (_, i) => pipe(`{n${String(i)}}`, D2, 60, D2));
  const seed = () =>
    sync(
      bitbucket({
        repos: { acme: [web, api] },
        pipelines: { "acme/web": [pipe("{p1}", D1, 60)], "acme/api": [pipe("{p4}", D1, 300)] },
      }),
      cfg(),
    );

  test("a capped repository keeps its stored lines and is named; the normal repository is still written", async () => {
    const first = await seed();
    // Only the web repository exceeds the page cap (1 page): it has a next page.
    const small = fakeBitbucket((url) => {
      if (!url.pathname.includes("/pipelines"))
        return { status: 200, body: { values: [web, api] } };
      return url.pathname.includes("/acme/web/")
        ? {
            status: 200,
            body: { values: recent.slice(0, 2), next: `${url.origin}${url.pathname}?page=2` },
          }
        : { status: 200, body: { values: [pipe("{p4}", D1, 300), pipe("{p5}", D2, 600)] } };
    });
    const r = await sync(small, cfg(), first.cursor ?? null, NOW + DAY, { maxPipelinePages: 1 });
    expect(stored()).toEqual([
      ["acme/api", "2026-11-02", 5, 0, false],
      ["acme/api", "2026-11-03", 10, 0, false],
      ["acme/web", "2026-11-02", 1, 0, false],
    ]);
    expect(gaps(r)["acme"]).toBe(BITBUCKET_COST_GAPS.pipelineCap("acme/web", "2026-11"));
    expect(pending(r)).toBeUndefined();
  });

  test("a repository refused with 403 keeps its stored lines and is named; the normal repository is still written", async () => {
    const first = await seed();
    const r = await sync(
      bitbucket({
        repos: { acme: [web, api] },
        pipelines: { "acme/web": [], "acme/api": [pipe("{p4}", D1, 300), pipe("{p5}", D2, 600)] },
        denied: ["acme/web"],
      }),
      cfg(),
      first.cursor ?? null,
      NOW + DAY,
    );
    expect(stored()).toEqual([
      ["acme/api", "2026-11-02", 5, 0, false],
      ["acme/api", "2026-11-03", 10, 0, false],
      ["acme/web", "2026-11-02", 1, 0, false],
    ]);
    expect(gaps(r)["acme"]).toBe(BITBUCKET_COST_GAPS.repoDenied("acme/web"));
    expect(pending(r)).toBeUndefined();
  });

  test("a pending old month does not block the current month when one repository is capped", async () => {
    const refused = await sync(
      fakeBitbucket(() => ({ status: 503 })),
      cfg(),
    );
    expect(pending(refused)).toContain("2026-10");
    const bb = fakeBitbucket((url) => {
      if (!url.pathname.includes("/pipelines")) {
        return { status: 200, body: { values: [web, api] } };
      }
      return url.pathname.includes("/acme/web/")
        ? {
            status: 200,
            body: { values: recent.slice(0, 2), next: `${url.origin}${url.pathname}?page=2` },
          }
        : { status: 200, body: { values: [pipe("{p5}", D2, 600)] } };
    });
    const r = await sync(bb, cfg(), refused.cursor ?? null, NOW, { maxPipelinePages: 1 });
    expect(stored()).toEqual([["acme/api", "2026-11-03", 10, 0, false]]);
    expect(pending(r)).toBeUndefined();
    expect(gaps(r)["acme"]).toContain("acme/web: more than 5,000 pipelines since");
  });
});

describe("bitbucket_billing sync: a run that cannot finish", () => {
  const data = { repos: { acme: [web, api] }, pipelines: {} as Record<string, unknown[]> };
  const full = () =>
    bitbucket({
      ...data,
      pipelines: { "acme/web": [pipe("{p1}", D1, 60)], "acme/api": [pipe("{p4}", D1, 300)] },
    });
  const refuseWrites = () =>
    db.run("CREATE TRIGGER refuse BEFORE INSERT ON cost_line BEGIN SELECT RAISE(ABORT, 'no'); END");

  test("lines the store refuses stay pending and are written by the next run", async () => {
    refuseWrites();
    const failed = await sync(full(), cfg());
    expect(stored()).toEqual([]);
    expect(pending(failed)).toContain("2026-11");
    db.run("DROP TRIGGER refuse");
    await sync(full(), cfg(), failed.cursor ?? null);
    expect(stored()).toEqual([
      ["acme/api", "2026-11-02", 5, 0, false],
      ["acme/web", "2026-11-02", 1, 0, false],
    ]);
  });

  test("a re-price that fails reads nothing and is tried again", async () => {
    const first = await sync(full(), cfg());
    refuseWrites();
    const bb = full();
    const failed = await sync(bb, cfg({ ratePerMinute: 0.02 }), first.cursor ?? null);
    expect(bb.calls).toEqual([]);
    // The cursor keeps the old rates, which is what makes the next run price again.
    expect(decodeCostSyncCursor(PREFIX, failed.cursor ?? null).rates).toBe(
      decodeCostSyncCursor(PREFIX, first.cursor ?? null).rates,
    );
    db.run("DROP TRIGGER refuse");
    await sync(full(), cfg({ ratePerMinute: 0.02 }), failed.cursor ?? null);
    expect(stored()).toEqual([
      ["acme/api", "2026-11-02", 5, 0.1, true],
      ["acme/web", "2026-11-02", 1, 0.02, true],
    ]);
  });
});

describe("bitbucket_billing sync: a listing that cannot be finished", () => {
  const page = (values: unknown[], next?: unknown) => ({
    status: 200,
    body: { values, ...(next === undefined ? {} : { next }) },
  });
  const expectRetry = (r: { cursor?: string | null }) => {
    expect(stored()).toEqual([]);
    expect(pending(r)).toContain("2026-11");
    expect(gaps(r)).toEqual({});
  };

  test("a next link that is not a usable URL is a retry", async () => {
    for (const next of [7, "", "page two"]) {
      expectRetry(
        await sync(
          fakeBitbucket((url) =>
            url.pathname.includes("/pipelines") ? page([pipe("{p1}", D1, 60)]) : page([web], next),
          ),
          cfg(),
        ),
      );
    }
  });

  test("a repository entry without an id or a name is a retry, not a shorter repository list", async () => {
    for (const bad of [{ full_name: "acme/x" }, { uuid: "{x}" }, null]) {
      expectRetry(
        await sync(
          fakeBitbucket((url) =>
            url.pathname.includes("/pipelines") ? page([pipe("{p1}", D1, 60)]) : page([web, bad]),
          ),
          cfg(),
        ),
      );
    }
  });

  const named = (names: readonly string[]): Repo[] =>
    names.map((n) => ({ uuid: `{r-${n}}`, full_name: `acme/${n}` }));

  test.each([
    ["a server error", () => ({ status: 503 })],
    ["a body that is no listing", () => ({ status: 200, body: {} })],
    [
      "a request that throws",
      () => {
        throw new Error("socket closed");
      },
    ],
  ])(
    "%s on one repository: the other is written, and the month is read again",
    async (_what, fail) => {
      const seeded = await sync(
        fakeBitbucket((url) =>
          url.pathname.includes("/pipelines") ? page([pipe("{old}", D1, 60)]) : page([api]),
        ),
        cfg(),
      );
      const broken = fakeBitbucket((url) => {
        if (!url.pathname.includes("/pipelines")) return page([api, web]);
        return url.pathname.includes("/acme/api/") ? fail() : page([pipe("{p1}", D2, 120)]);
      });
      const r = await sync(broken, cfg(), seeded.cursor ?? null);
      expect(stored()).toEqual([
        ["acme/api", "2026-11-02", 1, 0, false],
        ["acme/web", "2026-11-03", 2, 0, false],
      ]);
      expect(gaps(r)["acme"]).toBe(BITBUCKET_COST_GAPS.repoFailed("acme/api"));
      expect(pending(r)).toEqual(["2026-11"]);
      // In the next month, past its fifth day, only the pending list still asks for November.
      const later = fakeBitbucket((url) => {
        if (!url.pathname.includes("/pipelines")) return page([api, web]);
        return page([pipe(url.pathname, D2, url.pathname.includes("/acme/api/") ? 600 : 120)]);
      });
      const next = await sync(later, cfg(), r.cursor ?? null, Date.UTC(2026, 11, 20));
      expect(stored()).toEqual([
        ["acme/api", "2026-11-03", 10, 0, false],
        ["acme/web", "2026-11-03", 2, 0, false],
      ]);
      expect(gaps(next)).toEqual({});
      expect(pending(next)).toBeUndefined();
    },
  );

  test("when no repository can be read, nothing is written and nothing is claimed", async () => {
    const down = fakeBitbucket((url) =>
      url.pathname.includes("/pipelines") ? { status: 503 } : page([web, api]),
    );
    expectRetry(await sync(down, cfg()));
  });

  test("three failures in a row end the asking; a repository between two failures does not", async () => {
    const asked = async (names: string[], bad: string[]): Promise<number> => {
      const bb = fakeBitbucket((url) => {
        if (!url.pathname.includes("/pipelines")) return page(named(names));
        return bad.some((b) => url.pathname.includes(`/acme/${b}/`))
          ? { status: 503 }
          : page([pipe(url.pathname, D1, 60)]);
      });
      const r = await sync(bb, cfg());
      expect(pending(r)).toContain("2026-11");
      return bb.calls.filter((c) => c.url.includes("/pipelines")).length;
    };
    expect(await asked(["a", "b", "c", "d", "e", "f"], ["b", "c", "d"])).toBe(4);
    expect(await asked(["a", "b", "c", "d", "e", "f"], ["a", "b", "d", "e"])).toBe(6);
  });

  test("a 429 on one repository stops the workspace: nothing is written", async () => {
    const bb = fakeBitbucket((url) => {
      if (!url.pathname.includes("/pipelines")) return page([web, api]);
      return url.pathname.includes("/acme/api/")
        ? { status: 429, headers: { "retry-after": "1" } }
        : page([pipe("{p1}", D1, 60)]);
    });
    expectRetry(await sync(bb, cfg()));
  });
});
