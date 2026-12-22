import { describe, expect, test } from "bun:test";
import { AWS_COST_REVERSIBILITY } from "./aws-cost-reversibility.ts";
import { AZURE_COST_REVERSIBILITY } from "./azure-cost-reversibility.ts";
import { restoreFields } from "./cost-captures.ts";
import { GCP_COST_REVERSIBILITY } from "./gcp-cost-reversibility.ts";
import type { ReversibilityDecl } from "./types.ts";
import { VANTAGE_COST_REVERSIBILITY } from "./vantage-cost-reversibility.ts";

describe("restoreFields", () => {
  const captured = { a: '"old"', b: "2", c: "none" };

  test("gives the old value of each field the call set and changed, and no other", () => {
    expect(restoreFields({ a: "new", b: 2 }, captured, ["a", "b", "c"])).toEqual({ a: "old" });
    expect(restoreFields({}, captured, ["a", "b", "c"])).toEqual({});
  });

  test("one field that cannot be restored voids the whole set, whatever came before it", () => {
    expect(restoreFields({ a: "new", c: "x" }, captured, ["a", "c"])).toBeNull();
    expect(restoreFields({ a: "new", d: "x" }, captured, ["a", "d"])).toBeNull();
  });

  test("compares in the form the capture holds when the input spells the field differently", () => {
    const sent = (_key: string, value: unknown): unknown => Number(value);
    expect(restoreFields({ b: "2" }, captured, ["b"], sent)).toEqual({});
    expect(restoreFields({ b: "3" }, captured, ["b"], sent)).toEqual({ b: 2 });
  });
});

/** Two fields set, only the first captured: restoring one alone would be a partial inverse. */
const PARTIAL: ReadonlyArray<{
  readonly toolId: string;
  readonly decl: ReversibilityDecl | undefined;
  readonly input: Record<string, unknown>;
  readonly captured: Record<string, string>;
}> = [
  {
    toolId: "aws_budget_update",
    decl: AWS_COST_REVERSIBILITY["aws_budget_update"]?.decl,
    input: { name: "b", amount: "20", timeUnit: "MONTHLY" },
    captured: { amount: '"10"', timeUnit: "none" },
  },
  {
    toolId: "azure_budget_update",
    decl: AZURE_COST_REVERSIBILITY["azure_budget_update"]?.decl,
    input: { scope: "s", name: "b", amount: 20, endDate: "2027-01-01" },
    captured: { amount: "10", endDate: "none" },
  },
  {
    toolId: "gcp_budget_update",
    decl: GCP_COST_REVERSIBILITY["gcp_budget_update"]?.decl,
    input: { budget: "b", amount: "20", displayName: "new" },
    captured: { amount: '"10"', displayName: "none" },
  },
  {
    toolId: "vantage_budget_update",
    decl: VANTAGE_COST_REVERSIBILITY["vantage_budget_update"]?.decl,
    input: { budgetToken: "t", name: "new", costReportToken: "r2" },
    captured: { name: '"old"', costReportToken: "none" },
  },
];

describe("a cost budget update is restored all or nothing", () => {
  for (const { toolId, decl, input, captured } of PARTIAL) {
    test(toolId, () => {
      if (decl?.class !== "reversible") throw new Error(`${toolId} is not reversible`);
      expect(decl.invert(input, captured)).toBeUndefined();
    });
  }
});
