import { describe, expect, test } from "bun:test";
import {
  amountFields,
  type BudgetAmount,
  budgetUpdateUndo,
  leftOut,
  type StoredAmounts,
} from "./cost-amounts.ts";

const amount = (month: string, value: number | undefined): BudgetAmount => ({
  key: month,
  label: month,
  amount: value,
});

/** An entry of a call, `{ month, amount }`; anything else cannot be read. */
function read(entry: unknown): BudgetAmount | undefined {
  const e = entry as { month?: unknown; amount?: unknown } | null;
  return typeof e?.month === "string" && typeof e.amount === "number"
    ? amount(e.month, e.amount)
    : undefined;
}

const whole = (...amounts: BudgetAmount[]): StoredAmounts => ({ amounts, missing: undefined });
const shown = (stored: StoredAmounts, given: unknown): Record<string, string> =>
  Object.fromEntries(amountFields(stored, given, read).map((f) => [f.label, f.value]));

describe("what the owner reads about a budget's amounts", () => {
  test("a month stored twice is not shown with either amount", () => {
    const stored = whole(amount("2026-01", 100), amount("2026-01", 900));
    expect(shown(stored, [{ month: "2026-01", amount: 5 }])["Amounts to set"]).toBe(
      "2026-01: (unknown) -> 5",
    );
  });

  test("a month not in a partial reply is not called new", () => {
    const partial = { amounts: [amount("2026-01", 1)], missing: "2 segments not shown" };
    expect(shown(partial, [{ month: "2026-02", amount: 5 }])).toEqual({
      "Amounts to set": "2026-02: (unknown: not all stored amounts were read) -> 5",
      "Other amounts, unchanged": "1 (and 2 segments not shown)",
    });
  });

  test("new amounts that cannot be read are said to be unreadable, not shown in part", () => {
    const stored = whole(amount("2026-01", 1));
    expect(shown(stored, [{ month: "2026-01", amount: 5 }, { month: 2 }])).toEqual({
      "Amounts stored (the new ones could not be read)": "1",
    });
    expect(shown(stored, undefined)).toEqual({ "Amounts stored": "1" });
  });

  test("a reply that does not say how much it left out is never taken as whole", () => {
    expect(leftOut({ skipped: 0 }, "skipped", "entries")).toBeUndefined();
    expect(leftOut({}, "skipped", "entries")).toBe("an unknown number of entries");
    expect(leftOut({ skipped: "0" }, "skipped", "entries")).toBe("an unknown number of entries");
    expect(leftOut({ skipped: 3 }, "skipped", "entries")).toBe("3 entries");
  });
});

describe("the undo of a budget update", () => {
  const entry = budgetUpdateUndo({
    toolId: "vendor_budget_update",
    listKey: "entries",
    flags: ["active"],
    nameOk: (name) => name !== "",
    minAmount: 1,
    stored: (reply) => whole(...((reply as { stored: BudgetAmount[] }).stored ?? [])),
    read,
  });
  const reply = {
    name: "  team  ",
    active: true,
    stored: [amount("2026-01", 100), amount("2026-02", 200)],
  };
  const undo = (input: Record<string, unknown>, stored: unknown = reply) => {
    if (entry.decl.class !== "reversible" || entry.captures === undefined) throw new Error("decl");
    return entry.decl.invert(input, entry.captures.pick(stored, input, undefined));
  };
  const set = (month: string, value: number) => ({ month, amount: value });

  test("sends back only the amounts the call changed", () => {
    expect(undo({ budgetId: "b1", entries: [set("2026-01", 100), set("2026-02", 999)] })).toEqual({
      budgetId: "b1",
      entries: [set("2026-02", 200)],
    });
  });

  test("a call that changes nothing has no undo", () => {
    expect(undo({ budgetId: "b1", entries: [set("2026-01", 100)] })).toBeUndefined();
    expect(undo({ budgetId: "b1", name: " team " })).toBeUndefined();
  });

  test("an added amount, or an old one the tool would refuse, leaves no undo", () => {
    expect(undo({ budgetId: "b1", entries: [set("2026-03", 5)] })).toBeUndefined();
    const zero = { ...reply, stored: [amount("2026-01", 0)] };
    expect(undo({ budgetId: "b1", entries: [set("2026-01", 5)] }, zero)).toBeUndefined();
    for (const old of [2.5, 1e13]) {
      const stored = { ...reply, stored: [amount("2026-01", old)] };
      expect(undo({ budgetId: "b1", entries: [set("2026-01", 5)] }, stored)).toBeUndefined();
    }
  });

  test("without a budget id there is nothing to send it to", () => {
    expect(undo({ entries: [set("2026-02", 999)] })).toBeUndefined();
  });
});
