// The reversibility of the Kubecost budget writes (connectors 0.32.0): what a budget update
// captures, the inverse it builds and the cases with none, and the irreversible delete.
import { describe, expect, test } from "bun:test";

import {
  BUDGET,
  BUDGET_CREATE,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  budgetReply,
  capture,
  inverse,
  READ_VALUES,
} from "../testing/kubecost-cost-fixtures.ts";
import { installedToolsSource } from "./installed-schema-keys.test-helpers.ts";
import { REVERSIBILITY_TABLE } from "./reversibility.ts";

describe("Kubecost budget update: reversible by the same tool", () => {
  test("captures the name, workloads, interval, reset day and spend limit as JSON", () => {
    expect(capture(BUDGET_UPDATE, { budgetId: BUDGET, name: "x" }, budgetReply())).toEqual({
      name: '"payments monthly"',
      values: JSON.stringify(READ_VALUES),
      interval: '"monthly"',
      intervalDay: "1",
      spendLimit: "400",
    });
  });

  test("what the update's schema would not take back is captured as none", () => {
    const cases: readonly [Record<string, unknown>, string][] = [
      [{ name: "  " }, "name"],
      [{ name: null }, "name"],
      [{ values: {} }, "values"],
      [{ values: { namespace: [] } }, "values"],
      [{ values: { "1bad": ["x"] } }, "values"],
      [{ values: { namespace: ["a\u0007b"] } }, "values"],
      [
        { values: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`c${i}`, ["x"]])) },
        "values",
      ],
      // Workloads too long for a capture (512 characters).
      [{ values: { namespace: Array.from({ length: 40 }, (_, i) => `namespace-${i}`) } }, "values"],
      [{ period: "daily" }, "interval"],
      [{ period: null }, "interval"],
      [{ intervalDay: null }, "intervalDay"],
      [{ intervalDay: 0 }, "intervalDay"], // a monthly budget resets on day 1 to 31
      [{ period: "weekly", intervalDay: 7 }, "intervalDay"],
      [{ period: "daily", intervalDay: 1 }, "intervalDay"], // no interval to judge the day by
      [{ limit: null }, "spendLimit"],
      [{ limit: 0 }, "spendLimit"],
      [{ limit: 12.5 }, "spendLimit"],
      [{ limit: 2e12 }, "spendLimit"],
    ];
    for (const [over, key] of cases) {
      expect(
        capture(BUDGET_UPDATE, { budgetId: BUDGET }, budgetReply(over))[key],
        JSON.stringify(over),
      ).toBe("none");
    }
    expect(
      capture(
        BUDGET_UPDATE,
        { budgetId: BUDGET },
        budgetReply({ period: "weekly", intervalDay: 0 }),
      ),
    ).toMatchObject({ interval: '"weekly"', intervalDay: "0" });
  });

  test("the inverse sets back the fields the call changed, and only those", () => {
    expect(
      inverse(
        BUDGET_UPDATE,
        { budgetId: BUDGET, name: "payments", spendLimit: 900 },
        budgetReply(),
      ),
    ).toEqual({ budgetId: BUDGET, name: "payments monthly", spendLimit: 400 });
    expect(
      inverse(
        BUDGET_UPDATE,
        { budgetId: BUDGET, values: { namespace: ["payments"] } },
        budgetReply(),
      ),
    ).toEqual({ budgetId: BUDGET, values: READ_VALUES });
    // A new interval is undone with the old reset day, even when the day number did not change.
    expect(
      inverse(
        BUDGET_UPDATE,
        { budgetId: BUDGET, interval: "weekly", intervalDay: 1 },
        budgetReply(),
      ),
    ).toEqual({ budgetId: BUDGET, interval: "monthly", intervalDay: 1 });
    // A new reset day alone is undone alone.
    expect(inverse(BUDGET_UPDATE, { budgetId: BUDGET, intervalDay: 15 }, budgetReply())).toEqual({
      budgetId: BUDGET,
      intervalDay: 1,
    });
    // A name the call left as it was (once trimmed) is not set back.
    expect(
      inverse(
        BUDGET_UPDATE,
        { budgetId: BUDGET, name: " payments monthly ", spendLimit: 900 },
        budgetReply(),
      ),
    ).toEqual({ budgetId: BUDGET, spendLimit: 400 });
  });

  test("no inverse when it would be incomplete or change nothing", () => {
    const none: readonly [Record<string, unknown>, Record<string, unknown>][] = [
      // a limit set on a budget whose old limit could not be read
      [{ budgetId: BUDGET, spendLimit: 900 }, { limit: null }],
      // a reset day set where the old one was absent
      [{ budgetId: BUDGET, intervalDay: 3 }, { intervalDay: null }],
      // a new interval where the old reset day cannot be written back with the old interval
      [{ budgetId: BUDGET, interval: "weekly", intervalDay: 2 }, { intervalDay: 0 }],
      // a new interval where the old one is not weekly or monthly
      [{ budgetId: BUDGET, interval: "weekly", intervalDay: 2 }, { period: "quarterly" }],
      // workloads replaced where the old ones were empty
      [{ budgetId: BUDGET, values: { namespace: ["a"] } }, { values: {} }],
      // a name set where the old one is missing
      [{ budgetId: BUDGET, name: "new" }, { name: "" }],
      // nothing changed
      [{ budgetId: BUDGET, name: "payments monthly", spendLimit: 400 }, {}],
      [{ budgetId: BUDGET, values: READ_VALUES }, {}],
      [{ budgetId: BUDGET }, {}],
      // no id
      [{ name: "payments" }, {}],
    ];
    for (const [input, over] of none)
      expect(
        inverse(BUDGET_UPDATE, input, budgetReply(over)),
        JSON.stringify(input),
      ).toBeUndefined();
  });

  test("the type and the alert actions are never part of the undo", () => {
    const decl = REVERSIBILITY_TABLE[BUDGET_UPDATE]?.decl;
    expect(decl?.class).toBe("reversible");
    if (decl?.class !== "reversible") throw new Error("not reversible");
    expect(decl.inverse).toBe(BUDGET_UPDATE);
    expect(decl.fromBefore).toEqual(["name", "values", "interval", "intervalDay", "spendLimit"]);
    const captured = capture(BUDGET_UPDATE, { budgetId: BUDGET }, budgetReply());
    expect(Object.keys(captured)).not.toContain("budgetType");
    expect(Object.keys(captured)).not.toContain("actions");
  });

  test("the schema bounds the capture checks are the installed connector's", () => {
    const src = installedToolsSource("kubecost");
    expect(src).toContain("const CATEGORY = /^[A-Za-z][A-Za-z0-9_.:/-]{0,252}$/;");
    expect(src).toContain(".min(1)\n          .max(253)");
    expect(src).toContain(".min(1)\n      .max(50)");
    expect(src).toContain("return n >= 1 && n <= 20;");
    expect(src).toContain('z.enum(["weekly", "monthly"])');
    expect(src).toContain("z.number().int().min(0).max(31)");
    expect(src).toContain("z.number().int().positive().max(1e12)");
    expect(src).toContain("z.string().trim().min(1).max(255)");
  });
});

describe("Kubecost budget writes: the rest", () => {
  test("the delete is irreversible, with a reason naming the new id; the create has no entry", () => {
    const decl = REVERSIBILITY_TABLE[BUDGET_DELETE]?.decl;
    expect(decl?.class).toBe("irreversible");
    expect(decl?.class === "irreversible" ? decl.reason : "").toMatch(/new id/);
    expect(REVERSIBILITY_TABLE[BUDGET_CREATE]).toBeUndefined();
  });
});
