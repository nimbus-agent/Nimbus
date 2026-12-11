// The CloudHealth cost sync over the REAL capabilities, store and index; only CloudHealth is scripted.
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
import {
  CLOUDHEALTH_GAPS,
  cloudhealthReportUrl,
  createCloudhealthSyncable,
} from "./cloudhealth-sync.ts";

const NOW = Date.UTC(2026, 10, 5, 9);
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.cloudhealth;

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("cloudhealth.api_key", "ch-secret");
});
afterEach(() => db.close());

function ctx(): SyncContext {
  upsertSchedulerRegistration(db, "cloudhealth", DAY, Date.now(), false);
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "cloudhealth"),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      cloudhealth: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
    depth: "full",
  } as SyncContext;
}

const days = (from: number, to: number, month: string) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${month}-${String(from + i).padStart(2, "0")}`);

function report(labels: readonly string[], cost = 2): unknown {
  return {
    dimensions: [
      { time: labels.map((label) => ({ name: label, label })) },
      { "AWS-Account": [{ name: "111111111111", label: "111111111111" }] },
      { "AWS-Service-Category": [{ name: "EC2", label: "EC2" }] },
    ],
    data: labels.map(() => [[[cost]]]),
  };
}

function cloudhealth(answer: () => Response) {
  const seen: { url: string; auth: string | undefined }[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    seen.push({
      url,
      auth: (init?.headers as Record<string, string> | undefined)?.["Authorization"],
    });
    return answer();
  };
  return { fetch, seen };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function run(answer: () => Response, cursor: string | null = null) {
  const ch = cloudhealth(answer);
  const r = await createCloudhealthSyncable({ now: () => NOW, fetch: ch.fetch }).sync(
    ctx(),
    cursor,
  );
  const next = r.cursor ?? null;
  return { r, seen: ch.seen, cursor: next, decoded: decodeCostSyncCursor(PREFIX, next) };
}

const stored = () =>
  readCostLines(db, { fromDay: "2026-01-01", toDay: "2026-12-31" }).filter(
    (l) => l.source === "cloudhealth",
  );

describe("the CloudHealth cost sync (Phase 8 S5a-4)", () => {
  test("one Bearer request; October in full and November to date are written; October is recorded as full", async () => {
    const { seen, decoded } = await run(() =>
      json(report([...days(1, 31, "2026-10"), ...days(1, 4, "2026-11")])),
    );
    expect(seen).toEqual([{ url: cloudhealthReportUrl(), auth: "Bearer ch-secret" }]);
    expect(stored()).toHaveLength(35);
    expect(
      stored().every(
        (l) => l.billingAccountId === "cloudhealth" && l.subAccountId === "111111111111",
      ),
    ).toBe(true);
    expect(decoded.fullMonths).toEqual(["2026-10"]);
    expect(decoded.gaps).toEqual({});
    expect(decoded.synced).toEqual({ cloudhealth: "2026-11-05" });
  });

  test("a later window starting mid-October keeps October's stored days and shows no gap", async () => {
    const first = await run(() =>
      json(report([...days(1, 31, "2026-10"), ...days(1, 4, "2026-11")])),
    );
    const second = await run(
      () => json(report([...days(10, 31, "2026-10"), ...days(1, 4, "2026-11")], 5)),
      first.cursor,
    );
    const oct = stored().filter((l) => l.billingPeriod === "2026-10");
    expect(oct).toHaveLength(31);
    expect(oct.find((l) => l.chargeDay === "2026-10-01")?.billedCost).toBe(2);
    expect(second.decoded.gaps).toEqual({});
  });

  test("401 is the access gap; nothing is written", async () => {
    const { decoded } = await run(() => new Response("", { status: 401 }));
    expect(decoded.gaps).toEqual({ cloudhealth: CLOUDHEALTH_GAPS.access });
    expect(stored()).toEqual([]);
  });

  test("503 and a failed request retry, keeping the earlier gap and day", async () => {
    const first = await run(() => new Response("", { status: 401 }));
    const second = await run(() => new Response("", { status: 503 }), first.cursor);
    expect(second.decoded.gaps).toEqual({ cloudhealth: CLOUDHEALTH_GAPS.access });
    const third = await run(() => {
      throw new Error("network");
    }, second.cursor);
    expect(third.decoded.gaps).toEqual({ cloudhealth: CLOUDHEALTH_GAPS.access });
  });

  test("a malformed report is a gap and writes nothing", async () => {
    const { decoded } = await run(() => json({ dimensions: [], data: [] }));
    expect(decoded.gaps["cloudhealth"]).toContain("unexpected dimensions");
    expect(stored()).toEqual([]);
  });

  test("no key: nothing is fetched", async () => {
    await vault.delete("cloudhealth.api_key");
    const { seen } = await run(() => json(report(days(1, 4, "2026-11"))));
    expect(seen).toEqual([]);
  });

  test("the key never reaches the cursor", async () => {
    const { cursor } = await run(() => new Response("ch-secret", { status: 401 }));
    expect(Buffer.from((cursor ?? "").slice(PREFIX.length), "base64url").toString()).not.toContain(
      "ch-secret",
    );
  });
});
