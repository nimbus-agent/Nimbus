// Phase 8 S5a-4b final review: restatement clears come from the STORE (not a cursor a --full sync can reset), and
// a month over the row limit is read in weekly windows instead of being refused every day.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";

import { readCostLines } from "../finops/cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { FLEXERA_ROW_LIMIT } from "../finops/flexera-lines.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { createFlexeraSyncable, FLEXERA_GAPS } from "./flexera-sync.ts";

const NOW = Date.UTC(2026, 10, 3, 9);
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.flexera;
const ORG = "12345";

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("flexera.refresh_token", "rt");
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
const row = (day: string, vendor = "AWS") => ({
  timestamp: `${day}T00:00:00Z`,
  dimensions: { vendor, vendor_account: "1", vendor_account_name: "p", service: "EC2" },
  metrics: { cost_nonamortized_unblended_adj: 2, cost_amortized_unblended_adj: 1 },
});

function flexera(costs: (start: string, end: string) => Response, token?: () => Response) {
  const windows: Array<[string, string]> = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.endsWith("/oidc/token")) return token?.() ?? json({ access_token: "at" });
    if (url.includes("/settings/currency_code")) return json({ value: "USD" });
    if (url.includes("/billing_centers")) return json([{ id: "bc", parent_id: null }]);
    const b = JSON.parse(String(init?.body)) as { start_at: string; end_at: string };
    windows.push([b.start_at, b.end_at]);
    return costs(b.start_at, b.end_at);
  };
  return { fetch, windows };
}

async function run(f: ReturnType<typeof flexera>, cursor: string | null = null, c = ctx()) {
  const r = await createFlexeraSyncable({ now: () => NOW, fetch: f.fetch }).sync(c, cursor);
  return { cursor: r.cursor ?? null, decoded: decodeCostSyncCursor(PREFIX, r.cursor ?? null) };
}

const providers = () =>
  [
    ...new Set(
      readCostLines(db, { fromDay: "2026-01-01", toDay: "2026-12-31" }).map((l) => l.provider),
    ),
  ].sort();

describe("restatement clears come from the store", () => {
  test("after a --full sync (cursor reset), a provider gone from Flexera is still cleared", async () => {
    await run(flexera((s) => json({ rows: [row(s), row(s, "GCP")] })));
    expect(providers()).toEqual(["aws", "gcp"]);
    await run(
      flexera((s) => json({ rows: [row(s)] })),
      null,
    );
    expect(providers()).toEqual(["aws"]);
  });

  test("a failed clear is retried by the next run, and then the provider is gone", async () => {
    await run(flexera((s) => json({ rows: [row(s), row(s, "GCP")] })));
    const real = ctx();
    const failing = ctx({
      replaceCostLinesForMonth: (t, lines) => {
        if (t.provider === "gcp") throw new Error("refused");
        return real.replaceCostLinesForMonth(t, lines);
      },
    } as Partial<SyncContext>);
    const second = await run(
      flexera((s) => json({ rows: [row(s)] })),
      null,
      failing,
    );
    expect(providers()).toEqual(["aws", "gcp"]);
    await run(
      flexera((s) => json({ rows: [row(s)] })),
      second.cursor,
    );
    expect(providers()).toEqual(["aws"]);
  });
});

describe("a month over the row limit", () => {
  test("is read in weekly windows and written whole", async () => {
    const many = (s: string) => Array.from({ length: FLEXERA_ROW_LIMIT }, () => row(s));
    const spanDays = (s: string, e: string) => (Date.parse(e) - Date.parse(s)) / DAY;
    const f = flexera((s, e) => json({ rows: spanDays(s, e) > 7 ? many(s) : [row(s)] }));
    const { decoded } = await run(f);
    expect(decoded.gaps).toEqual({});
    const nov = f.windows.filter(([s]) => s.startsWith("2026-11"));
    expect(nov[0]).toEqual(["2026-11-01", "2026-11-04"]);
    const oct = f.windows.filter(([s]) => s.startsWith("2026-10"));
    expect(oct).toEqual([
      ["2026-10-01", "2026-11-01"],
      ["2026-10-01", "2026-10-08"],
      ["2026-10-08", "2026-10-15"],
      ["2026-10-15", "2026-10-22"],
      ["2026-10-22", "2026-10-29"],
      ["2026-10-29", "2026-11-01"],
    ]);
  });

  test("a week still over the limit is a month gap", async () => {
    const many = (s: string) => Array.from({ length: FLEXERA_ROW_LIMIT }, () => row(s));
    const { decoded } = await run(
      flexera((s) => json({ rows: s.startsWith("2026-11") ? many(s) : [row(s)] })),
    );
    expect(decoded.gaps[ORG]).toContain("limit");
  });
});

describe("gap wording", () => {
  test("an unreadable token reply is not called a refused token", async () => {
    const { decoded } = await run(
      flexera(
        () => json({ rows: [] }),
        () => new Response("<html>", { status: 200 }),
      ),
    );
    expect(decoded.gaps).toEqual({ [ORG]: FLEXERA_GAPS.tokenUnreadable });
  });

  test("a cost reply that is not JSON is a month gap, not an HTTP 200 refusal", async () => {
    const { decoded } = await run(
      flexera((s) => (s.startsWith("2026-11") ? new Response("<html>") : json({ rows: [row(s)] }))),
    );
    expect(decoded.gaps[ORG]).toBe(
      "Flexera's 2026-11 cost reply could not be read; that month was not updated",
    );
    expect(providers()).toEqual(["aws"]);
  });

  test("an org id that is not valid is a settings gap with no request", async () => {
    await vault.set("flexera.org_id", "a/b");
    const f = flexera(() => json({ rows: [] }));
    expect((await run(f)).decoded.gaps).toEqual({ flexera: FLEXERA_GAPS.settings });
    expect(f.windows).toEqual([]);
  });
});
