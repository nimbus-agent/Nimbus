// The Flexera One cost sync over the REAL capabilities, store and index; only Flexera is scripted.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";

import { readCostLines } from "../finops/cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { createFlexeraSyncable, FLEXERA_GAPS } from "./flexera-sync.ts";

const NOW = Date.UTC(2026, 10, 3, 9); // 2026-11-03: November and October are read
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.flexera;
const ORG = "12345";

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("flexera.refresh_token", "rt-secret");
  await vault.set("flexera.org_id", ORG);
});
afterEach(() => db.close());

function ctx(over: Partial<SyncContext> = {}): SyncContext {
  upsertSchedulerRegistration(db, "flexera", DAY, Date.now(), false);
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "flexera"),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      flexera: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
    depth: "full",
    ...over,
  } as SyncContext;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function row(day: string, vendor = "AWS", cost = 5): unknown {
  return {
    timestamp: `${day}T00:00:00Z`,
    dimensions: { vendor, vendor_account: "111", vendor_account_name: "prod", service: "EC2" },
    metrics: { cost_nonamortized_unblended_adj: cost, cost_amortized_unblended_adj: cost - 1 },
  };
}

interface Seen {
  url: string;
  method: string;
  body: string;
  headers: Record<string, string>;
}

/** Flexera: token, currency, centres, then `costs(month)` per cost request. */
function flexera(
  costs: (month: string, n: number) => Response,
  over: Partial<Record<"token" | "currency" | "centers", () => Response>> = {},
) {
  const seen: Seen[] = [];
  let n = 0;
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = String(init?.body ?? "");
    seen.push({
      url,
      method: init?.method ?? "GET",
      body,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    if (url.endsWith("/oidc/token"))
      return over.token?.() ?? json({ access_token: "at", expires_in: 3600 });
    if (url.includes("/settings/currency_code"))
      return over.currency?.() ?? json({ id: "currency_code", value: "EUR" });
    if (url.includes("/billing_centers")) {
      return (
        over.centers?.() ??
        json([
          { id: "bc-1", parent_id: null },
          { id: "bc-2" },
          { id: "bc-child", parent_id: "bc-1" },
        ])
      );
    }
    const month = String((JSON.parse(body) as { start_at: string }).start_at).slice(0, 7);
    return costs(month, n++);
  };
  return { fetch, seen };
}

async function run(f: ReturnType<typeof flexera>, cursor: string | null = null, c = ctx()) {
  const r = await createFlexeraSyncable({ now: () => NOW, fetch: f.fetch }).sync(c, cursor);
  return { cursor: r.cursor ?? null, decoded: decodeCostSyncCursor(PREFIX, r.cursor ?? null) };
}

const stored = () =>
  readCostLines(db, { fromDay: "2026-01-01", toDay: "2026-12-31" }).filter(
    (l) => l.source === "flexera",
  );

describe("the Flexera One cost sync (Phase 8 S5a-4b)", () => {
  test("the token form, the currency, the top-level centres and the request body are as documented", async () => {
    const f = flexera((m) => json({ rows: [row(`${m}-02`)] }));
    await run(f);
    const token = f.seen[0] as Seen;
    expect(token.url).toBe("https://login.flexera.com/oidc/token");
    expect(token.body).toBe("grant_type=refresh_token&refresh_token=rt-secret");
    expect(f.seen[1]?.url).toBe(
      `https://api.optima.flexeraeng.com/bill-analysis/orgs/${ORG}/settings/currency_code`,
    );
    expect(f.seen[1]?.headers["Api-Version"]).toBe("0.1");
    expect(f.seen[2]?.url).toBe(
      `https://api.optima.flexeraeng.com/analytics/orgs/${ORG}/billing_centers?view=allocation_table`,
    );
    const cost = f.seen.find((s) => s.url.endsWith("/costs/aggregated")) as Seen;
    expect(cost.headers["Authorization"]).toBe("Bearer at");
    expect(cost.headers["Api-Version"]).toBe("1.0");
    expect(JSON.parse(cost.body)).toEqual({
      dimensions: ["vendor", "vendor_account", "vendor_account_name", "service"],
      metrics: ["cost_nonamortized_unblended_adj", "cost_amortized_unblended_adj"],
      billing_center_ids: ["bc-1", "bc-2"],
      granularity: "day",
      start_at: "2026-11-01",
      end_at: "2026-11-04",
      filter: null,
      limit: 100000,
    });
    expect(f.seen.filter((s) => s.url.endsWith("/oidc/token"))).toHaveLength(1);
  });

  test("the region picks the hosts", async () => {
    await vault.set("flexera.region", "eu");
    const f = flexera((m) => json({ rows: [row(`${m}-02`)] }));
    await run(f);
    expect(f.seen[0]?.url).toBe("https://login.flexera.eu/oidc/token");
    expect(f.seen[1]?.url.startsWith("https://api.optima-eu.flexeraeng.com/")).toBe(true);
  });

  test("lines are written per provider in the org's currency and recorded in the cursor", async () => {
    const { decoded } = await run(
      flexera((m) => json({ rows: [row(`${m}-02`), row(`${m}-02`, "Google Cloud")] })),
    );
    expect(stored().every((l) => l.currency === "EUR" && l.billingAccountId === ORG)).toBe(true);
    expect(decoded.providersByScope).toEqual({
      [ORG]: { "2026-10": ["aws", "gcp"], "2026-11": ["aws", "gcp"] },
    });
  });

  test("a provider absent on restatement is cleared with []", async () => {
    const first = await run(
      flexera((m) => json({ rows: [row(`${m}-02`), row(`${m}-02`, "GCP")] })),
    );
    const second = await run(
      flexera((m) => json({ rows: [row(`${m}-02`)] })),
      first.cursor,
    );
    expect(stored().some((l) => l.provider === "gcp")).toBe(false);
    expect(second.decoded.providersByScope?.[ORG]?.["2026-11"]).toEqual(["aws"]);
  });

  test("a failed [] clear keeps the provider in the cursor, which survives the retry", async () => {
    const first = await run(
      flexera((m) => json({ rows: [row(`${m}-02`), row(`${m}-02`, "GCP")] })),
    );
    const c = ctx();
    const real = c.replaceCostLinesForMonth;
    const failing = ctx({
      replaceCostLinesForMonth: (t, lines) => {
        if (t.provider === "gcp") throw new Error("refused");
        return real(t, lines);
      },
    } as Partial<SyncContext>);
    const second = await run(
      flexera((m) => json({ rows: [row(`${m}-02`)] })),
      first.cursor,
      failing,
    );
    expect(second.decoded.providersByScope?.[ORG]?.["2026-11"]).toEqual(["aws", "gcp"]);
  });

  test("100000 rows are a month gap and nothing is written for that month", async () => {
    const many = Array.from({ length: 100_000 }, () => row("2026-11-02"));
    const { decoded } = await run(
      flexera((m) => json({ rows: m === "2026-11" ? many : [row(`${m}-02`)] })),
    );
    expect(decoded.gaps[ORG]).toContain("the request's limit");
    expect(stored().some((l) => l.billingPeriod === "2026-11")).toBe(false);
  });

  test("a row after today leaves the month unwritten", async () => {
    const { decoded } = await run(
      flexera((m) => json({ rows: [row(m === "2026-11" ? "2026-11-20" : `${m}-02`)] })),
    );
    expect(decoded.gaps[ORG]).toContain("could not be read");
    expect(stored().some((l) => l.billingPeriod === "2026-11")).toBe(false);
  });

  test("a 429 on the second month keeps the first month's write and retries the rest", async () => {
    const f = flexera((m, n) =>
      n === 1 ? new Response("", { status: 429 }) : json({ rows: [row(`${m}-02`)] }),
    );
    const { decoded } = await run(f);
    expect(stored().map((l) => l.billingPeriod)).toEqual(["2026-11"]);
    expect(decoded.pending[ORG]).toEqual(["2026-10"]);
  });

  test("a missing or non-ISO currency is a gap; nothing is requested after it", async () => {
    const f = flexera(() => json({ rows: [] }), { currency: () => json({ value: "euro" }) });
    const { decoded } = await run(f);
    expect(decoded.gaps).toEqual({ [ORG]: FLEXERA_GAPS.currency });
    expect(f.seen.some((s) => s.url.endsWith("/costs/aggregated"))).toBe(false);
  });

  test("no top-level billing centre is a gap", async () => {
    const f = flexera(() => json({ rows: [] }), {
      centers: () => json([{ id: "x", parent_id: "y" }]),
    });
    expect((await run(f)).decoded.gaps).toEqual({ [ORG]: FLEXERA_GAPS.centers });
  });

  test("a refused refresh token is the access gap whose text holds neither token nor body", async () => {
    const f = flexera(() => json({ rows: [] }), {
      token: () => new Response("rt-secret invalid_grant", { status: 400 }),
    });
    const { cursor, decoded } = await run(f);
    expect(decoded.gaps).toEqual({ [ORG]: FLEXERA_GAPS.refresh });
    expect(Buffer.from((cursor ?? "").slice(PREFIX.length), "base64url").toString()).not.toContain(
      "rt-secret",
    );
  });

  test("401 on costs is the access gap; 400 names the status", async () => {
    expect((await run(flexera(() => new Response("", { status: 401 })))).decoded.gaps).toEqual({
      [ORG]: FLEXERA_GAPS.access,
    });
    expect((await run(flexera(() => new Response("", { status: 400 })))).decoded.gaps).toEqual({
      [ORG]: FLEXERA_GAPS.refused(400),
    });
  });

  test("a stored region or org id that is not valid is a gap with no request", async () => {
    await vault.set("flexera.region", "mars");
    const f = flexera(() => json({ rows: [] }));
    expect((await run(f)).decoded.gaps).toEqual({ flexera: FLEXERA_GAPS.settings });
    expect(f.seen).toEqual([]);
  });

  test("no refresh token or no org id: nothing is fetched", async () => {
    await vault.delete("flexera.org_id");
    const f = flexera(() => json({ rows: [] }));
    await run(f);
    expect(f.seen).toEqual([]);
  });
});
