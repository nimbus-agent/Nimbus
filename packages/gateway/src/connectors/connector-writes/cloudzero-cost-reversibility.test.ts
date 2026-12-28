// The reversibility of the CloudZero writes (connectors 0.33.0): what a budget update and a status
// change capture, the inverses they build and the cases with none, and the irreversible delete.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  BUDGET,
  BUDGET_CREATE,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  budgetReply,
  capture,
  INSIGHT,
  INSIGHT_UPDATE,
  insightReply,
  inverse,
  RECOMMENDATION,
  RECOMMENDATION_UPDATE,
  recommendationReply,
  VIEW,
} from "../testing/cloudzero-cost-fixtures.ts";
import { installedConnectorsPackageRoot } from "../testing/connector-write-registrations.ts";
import { installedToolsSource } from "./installed-schema-keys.test-helpers.ts";
import { REVERSIBILITY_TABLE } from "./reversibility.ts";

const installed = (file: string): string =>
  readFileSync(
    join(installedConnectorsPackageRoot(), "connectors", "cloudzero", "src", file),
    "utf8",
  );

/** The 24 months of 2027 and 2028. */
const TWO_YEARS = Array.from(
  { length: 24 },
  (_, i) => `${String(2027 + Math.floor(i / 12))}-${String((i % 12) + 1).padStart(2, "0")}`,
);

describe("CloudZero budget update: reversible by the same tool", () => {
  test("captures the name, the view, and the old value of each month and percent the call gives", () => {
    expect(
      capture(
        BUDGET_UPDATE,
        {
          budgetId: BUDGET,
          monthlyLimits: [{ month: "2027-02", amount: 1500 }],
          alerts: [{ percent: 100, enabled: true }],
        },
        budgetReply(),
      ),
    ).toEqual({
      name: '"payments monthly"',
      viewId: JSON.stringify(VIEW),
      monthlyLimits: '[{"month":"2027-02","amount":1200}]',
      alerts: '[{"percent":100,"enabled":false}]',
    });
  });

  test("what the update's schema would not take back, or cannot remove, is captured as none", () => {
    const cases: readonly [Record<string, unknown>, Record<string, unknown>, string][] = [
      [{}, { name: "  " }, "name"],
      [{}, { name: null }, "name"],
      [{}, { viewId: null }, "viewId"],
      [{}, { viewId: "a/b" }, "viewId"],
      [{}, { viewId: ".." }, "viewId"],
      // a month the budget did not have: the update cannot remove it
      [{ monthlyLimits: [{ month: "2027-06", amount: 5 }] }, {}, "monthlyLimits"],
      // an old amount the update would not take: fractional, null, zero, too large
      [
        { monthlyLimits: [{ month: "2027-01", amount: 5 }] },
        { monthlyLimits: [{ month: "2027-01", amount: 1000.5 }] },
        "monthlyLimits",
      ],
      [
        { monthlyLimits: [{ month: "2027-01", amount: 5 }] },
        { monthlyLimits: [{ month: "2027-01", amount: null }] },
        "monthlyLimits",
      ],
      [
        { monthlyLimits: [{ month: "2027-01", amount: 5 }] },
        { monthlyLimits: [{ month: "2027-01", amount: 0 }] },
        "monthlyLimits",
      ],
      [
        { monthlyLimits: [{ month: "2027-01", amount: 5 }] },
        { monthlyLimits: [{ month: "2027-01", amount: 2e12 }] },
        "monthlyLimits",
      ],
      // a percent the budget did not have: the update cannot remove it
      [{ alerts: [{ percent: 75, enabled: true }] }, {}, "alerts"],
      // months too many for a capture (512 characters)
      [
        { monthlyLimits: TWO_YEARS.map((month) => ({ month, amount: 1 })) },
        { monthlyLimits: TWO_YEARS.map((month) => ({ month, amount: 1_000_000 })) },
        "monthlyLimits",
      ],
      // nothing given: nothing to set back
      [{}, {}, "monthlyLimits"],
      [{}, {}, "alerts"],
    ];
    for (const [input, over, key] of cases) {
      expect(
        capture(BUDGET_UPDATE, { budgetId: BUDGET, ...input }, budgetReply(over))[key],
        JSON.stringify([input, over]),
      ).toBe("none");
    }
  });

  test("the inverse sets back the fields, months and percents the call changed, and only those", () => {
    expect(
      inverse(
        BUDGET_UPDATE,
        { budgetId: BUDGET, name: "payments", viewId: "view-other" },
        budgetReply(),
      ),
    ).toEqual({ budgetId: BUDGET, name: "payments monthly", viewId: VIEW });
    expect(
      inverse(
        BUDGET_UPDATE,
        {
          budgetId: BUDGET,
          monthlyLimits: [
            { month: "2027-01", amount: 1000 },
            { month: "2027-02", amount: 1500 },
          ],
          alerts: [
            { percent: 50, enabled: true },
            { percent: 100, enabled: true },
          ],
        },
        budgetReply(),
      ),
    ).toEqual({
      budgetId: BUDGET,
      monthlyLimits: [{ month: "2027-02", amount: 1200 }],
      alerts: [{ percent: 100, enabled: false }],
    });
    // A name the call left as it was (once trimmed) is not set back.
    expect(
      inverse(
        BUDGET_UPDATE,
        { budgetId: BUDGET, name: " payments monthly ", viewId: "view-other" },
        budgetReply(),
      ),
    ).toEqual({ budgetId: BUDGET, viewId: VIEW });
  });

  test("no inverse when it would be incomplete or change nothing", () => {
    const none: readonly [Record<string, unknown>, Record<string, unknown>][] = [
      [{ budgetId: BUDGET, monthlyLimits: [{ month: "2027-06", amount: 5 }] }, {}],
      [{ budgetId: BUDGET, alerts: [{ percent: 75, enabled: true }] }, {}],
      [{ budgetId: BUDGET, name: "new" }, { name: "" }],
      [{ budgetId: BUDGET, viewId: "view-other" }, { viewId: null }],
      // nothing changed
      [{ budgetId: BUDGET, name: "payments monthly", viewId: VIEW }, {}],
      [{ budgetId: BUDGET, monthlyLimits: [{ month: "2027-01", amount: 1000 }] }, {}],
      [{ budgetId: BUDGET, alerts: [{ percent: 50, enabled: true }] }, {}],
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

  test("the declaration, and the schema bounds the capture checks are the installed connector's", () => {
    const decl = REVERSIBILITY_TABLE[BUDGET_UPDATE]?.decl;
    expect(decl?.class).toBe("reversible");
    if (decl?.class !== "reversible") throw new Error("not reversible");
    expect(decl.inverse).toBe(BUDGET_UPDATE);
    expect(decl.fromBefore).toEqual(["name", "viewId", "monthlyLimits", "alerts"]);
    const src = installedToolsSource("cloudzero");
    expect(src).toContain("amount: z.number().int().min(1).max(1e12)");
    expect(src).toContain("const budgetNameArg = z.string().trim().min(1).max(255);");
    expect(installed("client.ts")).toContain("export const ID = /^[A-Za-z0-9_.:-]{1,128}$/;");
    expect(installed("client.ts")).toContain(`.refine((s) => s !== "." && s !== "..",`);
  });
});

describe("CloudZero status writes: reversible by the same tool with the status read before", () => {
  test("an insight status change is undone by setting the old status again", () => {
    expect(
      capture(INSIGHT_UPDATE, { insightId: INSIGHT, status: "addressed" }, insightReply()),
    ).toEqual({ status: '"new"' });
    expect(
      inverse(INSIGHT_UPDATE, { insightId: INSIGHT, status: "addressed" }, insightReply()),
    ).toEqual({ insightId: INSIGHT, status: "new" });
  });

  test("a recommendation status change is undone without a reason: the activity log keeps the first", () => {
    expect(
      inverse(
        RECOMMENDATION_UPDATE,
        { recommendationId: RECOMMENDATION, status: "ignored", reason: "reserved capacity" },
        recommendationReply({ status: "in_progress" }),
      ),
    ).toEqual({ recommendationId: RECOMMENDATION, status: "in_progress" });
  });

  test("no inverse when the old status is one the tool does not take, absent, or unchanged", () => {
    for (const [id, input, reply] of [
      [INSIGHT_UPDATE, { insightId: INSIGHT, status: "ignored" }, insightReply({ status: "open" })],
      [INSIGHT_UPDATE, { insightId: INSIGHT, status: "ignored" }, insightReply({ status: null })],
      [INSIGHT_UPDATE, { insightId: INSIGHT, status: "new" }, insightReply()],
      [INSIGHT_UPDATE, { status: "ignored" }, insightReply()],
      // an insight status is not a recommendation status
      [
        RECOMMENDATION_UPDATE,
        { recommendationId: RECOMMENDATION, status: "ignored" },
        recommendationReply({ status: "on_hold" }),
      ],
      [
        RECOMMENDATION_UPDATE,
        { recommendationId: RECOMMENDATION, status: "not_started" },
        recommendationReply(),
      ],
    ] as const) {
      expect(inverse(id, input, reply), JSON.stringify(input)).toBeUndefined();
    }
  });

  test("the declarations, and the status lists are the installed connector's", () => {
    for (const id of [INSIGHT_UPDATE, RECOMMENDATION_UPDATE]) {
      const decl = REVERSIBILITY_TABLE[id]?.decl;
      expect(decl?.class, id).toBe("reversible");
      expect(decl?.class === "reversible" ? decl.inverse : "", id).toBe(id);
      expect(decl?.class === "reversible" ? decl.fromBefore : [], id).toEqual(["status"]);
    }
    expect(installed("insight.ts")).toContain(
      'export const INSIGHT_STATUSES = ["new", "in_progress", "on_hold", "addressed", "ignored"] as const;',
    );
    expect(installed("recommendation.ts")).toContain(
      'export const RECOMMENDATION_STATUSES = [\n  "not_started",\n  "in_progress",\n  "addressed",\n  "ignored",\n] as const;',
    );
  });
});

describe("CloudZero budget writes: the rest", () => {
  test("the delete is irreversible, with a reason naming the new id; the create has no entry", () => {
    const decl = REVERSIBILITY_TABLE[BUDGET_DELETE]?.decl;
    expect(decl?.class).toBe("irreversible");
    expect(decl?.class === "irreversible" ? decl.reason : "").toMatch(/new id/);
    expect(REVERSIBILITY_TABLE[BUDGET_CREATE]).toBeUndefined();
  });
});
