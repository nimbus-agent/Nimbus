import { describe, expect, test } from "bun:test";
import { FLEXERA_ROW_LIMIT, mapFlexeraRows } from "./flexera-lines.ts";

const ARGS = { month: "2026-10", today: "2026-11-05", currency: "EUR", orgId: "12345" };

function row(over: Record<string, unknown> = {}, dims: Record<string, unknown> = {}): unknown {
  return {
    timestamp: "2026-10-03T00:00:00Z",
    dimensions: {
      vendor: "AWS",
      vendor_account: "111111111111",
      vendor_account_name: "prod",
      service: "AmazonEC2",
      ...dims,
    },
    metrics: { cost_nonamortized_unblended_adj: 10, cost_amortized_unblended_adj: 8 },
    ...over,
  };
}

describe("mapFlexeraRows (Phase 8 S5a-4b)", () => {
  test("a row is a priced line in the org's scope, grouped by canonical provider", () => {
    const r = mapFlexeraRows([row(), row({}, { vendor: "Microsoft Azure", service: "VM" })], ARGS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect([...r.byProvider.keys()].sort()).toEqual(["aws", "azure"]);
    expect(r.byProvider.get("aws")?.[0]).toMatchObject({
      source: "flexera",
      provider: "aws",
      billingAccountId: "12345",
      billingPeriod: "2026-10",
      chargeDay: "2026-10-03",
      subAccountId: "111111111111",
      subAccountName: "prod",
      serviceName: "AmazonEC2",
      billedCost: 10,
      effectiveCost: 8,
      currency: "EUR",
      importId: "flexera:12345:2026-10",
    });
  });

  test("two vendor strings aliasing to aws on one grain merge; the first name is kept", () => {
    const r = mapFlexeraRows(
      [row(), row({}, { vendor: "Amazon Web Services", vendor_account_name: null })],
      ARGS,
    );
    expect(
      r.ok &&
        r.byProvider.get("aws")?.map((l) => [l.billedCost, l.effectiveCost, l.subAccountName]),
    ).toEqual([[20, 16, "prod"]]);
  });

  test("a null, blank or missing account is a line with no account", () => {
    for (const v of [null, "  ", undefined]) {
      const r = mapFlexeraRows([row({}, { vendor_account: v, vendor_account_name: v })], ARGS);
      expect(r.ok && r.byProvider.get("aws")?.[0]?.subAccountId).toBeNull();
      expect(r.ok && r.byProvider.get("aws")?.[0]?.subAccountName).toBeNull();
    }
  });

  test("every bad row leaves the month unmapped", () => {
    const bad: unknown[] = [
      row({ timestamp: "2026-11-01T00:00:00Z" }),
      row({ timestamp: "nope" }),
      row({ timestamp: "2026-11-06T00:00:00Z" }),
      row({}, { service: " " }),
      row({}, { vendor: "" }),
      row({}, { vendor_account: 7 }),
      row({ metrics: { cost_nonamortized_unblended_adj: "1", cost_amortized_unblended_adj: 1 } }),
      row({ metrics: { cost_nonamortized_unblended_adj: 1 } }),
      42,
    ];
    for (const b of bad) expect(mapFlexeraRows([row(), b], ARGS).ok).toBe(false);
  });

  test("a day after today in the current month is refused", () => {
    const r = mapFlexeraRows([row({ timestamp: "2026-11-06T00:00:00Z" })], {
      ...ARGS,
      month: "2026-11",
    });
    expect(r.ok).toBe(false);
  });

  test("rows at the limit are treated as truncated; a non-array is refused", () => {
    const many = Array.from({ length: FLEXERA_ROW_LIMIT }, () => row());
    expect(mapFlexeraRows(many, ARGS)).toEqual({
      ok: false,
      reason:
        "Flexera returned 100000 rows for 2026-10, the request's limit, so the month may be cut short; it was not updated",
    });
    expect(mapFlexeraRows({ rows: [] }, ARGS).ok).toBe(false);
  });

  test("no rows is an empty, valid month", () => {
    const r = mapFlexeraRows([], ARGS);
    expect(r.ok && r.byProvider.size).toBe(0);
  });
});
