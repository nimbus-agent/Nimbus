import { describe, expect, test } from "bun:test";
import { confirmedCostRow } from "./confirmed-cost-row.ts";
import { textField } from "./types.ts";

const PREVIEW = { target: "{name}", summary: "Delete {name}", fields: [textField("name")] };

describe("confirmedCostRow", () => {
  test("declares a Wave 4 mesh row with its preview and typed confirm, and no reader", () => {
    const r = confirmedCostRow("x_budget_create", "x.budget.create", PREVIEW, "create {name}");
    expect(r).toMatchObject({
      toolId: "x_budget_create",
      actionType: "x.budget.create",
      transport: "mesh",
      wave: 4,
      preview: PREVIEW,
      confirm: { template: "create {name}" },
    });
    expect(r.before).toBeUndefined();
  });

  test("carries the reader of a target that already exists", () => {
    const reader = {
      tool: "x_budget_get",
      argKeys: ["name"],
      args: () => undefined,
      select: () => [],
    };
    const r = confirmedCostRow("x_budget_delete", "x.budget.delete", PREVIEW, "{name}", reader);
    expect(r.before).toBe(reader);
  });
});
