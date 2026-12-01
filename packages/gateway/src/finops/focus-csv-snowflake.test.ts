// Phase 8 S4b: Snowflake's FOCUS provider names resolve to one provider id, and the lookup by slug keeps every
// existing multi-word AWS, Azure and GCP alias.
import { describe, expect, test } from "bun:test";

import { parseFocusCsv } from "./focus-csv.ts";

const HEADER =
  "BilledCost,BillingAccountId,BillingCurrency,ChargePeriodStart,ProviderName,ServiceName,SubAccountId";
const line = (provider: string): string => `1,acct,USD,2026-11-01T00:00:00Z,"${provider}",Svc,sub`;
const providerOf = (name: string): string | undefined =>
  parseFocusCsv([HEADER, line(name)].join("\n"), { importId: "i" }).lines[0]?.provider;

describe("FOCUS provider names", () => {
  test.each([
    ["Snowflake", "snowflake"],
    ["Snowflake Inc.", "snowflake"],
    ["Snowflake Computing", "snowflake"],
    ["Snowflake Computing, Inc.", "snowflake"],
    ["Amazon Web Services", "aws"],
    ["amazon  web services", "aws"],
    ["Microsoft Azure", "azure"],
    ["Google Cloud", "gcp"],
    ["Google Cloud Platform", "gcp"],
    ["Oracle Cloud", "oracle-cloud"],
  ])("%s → %s", (name, want) => {
    expect(providerOf(name)).toBe(want);
  });

  test("a Snowflake name under --provider aws is a conflict, not silently re-labelled", () => {
    const r = parseFocusCsv([HEADER, line("Snowflake Inc.")].join("\n"), {
      importId: "i",
      provider: "aws",
    });
    expect(r.lines).toEqual([]);
    expect(r.skipped[0]?.reason).toContain("--provider aws");
  });
});
